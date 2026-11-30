import { createHmac } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/app.ts";
import type { RememberRequest } from "../src/generated/prisma/client.ts";
import { encrypt } from "../src/lib/crypto.ts";
import { prisma } from "../src/lib/prisma.ts";
import { parseRememberCommand, parseReply, REMEMBER_COMMAND } from "../src/lib/webhook.ts";
import type { Forge } from "../src/services/forge.ts";
import { mergePolicy, OPEN_LAYER, policyFor } from "../src/services/privacyPolicy.ts";
import { claimNextRemember } from "../src/worker/rememberQueue.ts";
import { pruneRuleHistory } from "../src/worker/retention.ts";
import {
  MAX_PENDING_COMMAND_SUGGESTIONS,
  MAX_REQUESTS_PER_CHANGE,
  rememberMarker,
  runRemember,
  type RunRememberDeps,
} from "../src/worker/runRemember.ts";
import { fetchStub } from "./helpers/fetchStub.ts";
import { fakeModel } from "./helpers/model.ts";
import { createUser } from "./helpers/users.ts";

const SECRET = "webhook-secret";
let workspaceId: string;
let cookie: string;

async function githubRepo() {
  const connection = await prisma.forgeConnection.create({
    data: { workspaceId, provider: "github", host: "github.com", kind: "github_app", installationId: "55", accountLogin: "acme" },
  });
  return prisma.repository.create({
    data: { connectionId: connection.id, provider: "github", host: "github.com", fullPath: "acme/web", externalId: "900", defaultBranch: "main", enabled: true },
  });
}

async function gitlabRepo() {
  const connection = await prisma.forgeConnection.create({
    data: { workspaceId, provider: "gitlab", host: "gitlab.com", kind: "token", accountLogin: "bot", encryptedToken: encrypt("glpat") },
  });
  return prisma.repository.create({
    data: {
      connectionId: connection.id,
      provider: "gitlab",
      host: "gitlab.com",
      fullPath: "team/app",
      externalId: "77",
      defaultBranch: "main",
      enabled: true,
      webhookId: "h1",
      encryptedWebhookSecret: encrypt("gl-secret"),
    },
  });
}

function sendGithub(event: string, payload: unknown) {
  const body = JSON.stringify(payload);
  const signature = `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;
  return request(app)
    .post("/api/webhooks/github")
    .set("Content-Type", "application/json")
    .set("X-GitHub-Event", event)
    .set("X-Hub-Signature-256", signature)
    .send(body);
}

function sendGitlab(repoId: string, payload: unknown) {
  return request(app)
    .post(`/api/webhooks/gitlab/${repoId}`)
    .set("Content-Type", "application/json")
    .set("X-Gitlab-Event", "Note Hook")
    .set("X-Gitlab-Token", "gl-secret")
    .send(JSON.stringify(payload));
}

function enable() {
  return prisma.workspace.update({
    where: { id: workspaceId },
    data: { ruleSuggestionsEnabled: true, reviewSettings: { llm: { connection: "anthropic" } } },
  });
}

const GH_TOKEN = {
  method: "POST",
  url: /\/app\/installations\/55\/access_tokens$/,
  body: { token: "inst", expires_at: new Date(Date.now() + 3600_000).toISOString() },
};

function ghRoles(roles: Record<string, string> = { alice: "write" }) {
  return [
    ...Object.entries(roles).map(([login, role]) => ({
      url: new RegExp(`/repos/acme/web/collaborators/${login}/permission$`),
      body: { role_name: role, user: { login, permissions: { push: ["admin", "maintain", "write"].includes(role) } } },
    })),
    { url: /\/repos\/acme\/web\/collaborators\/[^/]+\/permission$/, status: 404, body: { message: "Not Found" } },
  ];
}

const CONVENTION = "Never call the database from a controller; go through a repository.";

const issueComment = (body: string, login = "alice", id = 501) => ({
  action: "created",
  installation: { id: 55 },
  repository: { id: 900 },
  issue: { number: 42, pull_request: {} },
  comment: { id, body, author_association: "MEMBER", user: { login, type: "User" } },
});

const diffComment = (body: string, extra: Record<string, unknown> = {}) => ({
  action: "created",
  installation: { id: 55 },
  repository: { id: 900 },
  pull_request: { number: 42, head: { sha: "sha1" } },
  comment: { id: 701, body, author_association: "MEMBER", user: { login: "alice", type: "User" }, path: "src/api/users.ts", line: 9, ...extra },
});

beforeEach(async () => {
  await prisma.workspace.deleteMany();
  await prisma.user.deleteMany();
  const created = await createUser();
  workspaceId = created.workspace.id;
  cookie = created.cookie;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("parseRememberCommand", () => {
  it("takes everything after the command, across lines", () => {
    expect(parseRememberCommand(`/sentryward remember ${CONVENTION}`)).toBe(CONVENTION);
    expect(parseRememberCommand("Good catch.\n/sentryward remember Use the logger,\nnot console.log.")).toBe("Use the logger,\nnot console.log.");
    expect(parseRememberCommand("/Sentryward   Remember   spaced out  ")).toBe("spaced out");
  });

  it("returns an empty text for a bare command and null without one", () => {
    expect(parseRememberCommand("/sentryward remember")).toBe("");
    expect(parseRememberCommand("/sentryward rememberx this")).toBeNull();
    expect(parseRememberCommand("please /sentryward remember this")).toBeNull();
    expect(REMEMBER_COMMAND.test("/sentryward review")).toBe(false);
  });

  it("caps the text at a rule description's length", () => {
    expect(parseRememberCommand(`/sentryward remember ${"x".repeat(1500)}`)).toHaveLength(1000);
  });

  it("is not a thread question or ignore command by itself", () => {
    // The handlers branch on REMEMBER_COMMAND before parseReply is reached.
    expect(parseReply("/sentryward remember x")).toEqual({ kind: "question" });
  });
});

describe("webhook intake", () => {
  it("queues a request from a GitHub pull request comment, once per comment", async () => {
    const repo = await githubRepo();
    vi.stubGlobal("fetch", fetchStub([GH_TOKEN, ...ghRoles()]).fetch);

    const first = await sendGithub("issue_comment", issueComment(`/sentryward remember ${CONVENTION}`));
    const again = await sendGithub("issue_comment", issueComment(`/sentryward remember ${CONVENTION}`));

    expect(first.body.outcome).toBe("remember_queued");
    expect(again.body.outcome).toBe("duplicate");
    expect(await prisma.rememberRequest.findMany()).toMatchObject([
      { repositoryId: repo.id, number: 42, commentId: "501", threadId: null, file: null, actor: "alice", text: CONVENTION, status: "queued" },
    ]);
    expect(await prisma.reviewJob.count()).toBe(0);
  });

  it("refuses someone without push access, and ignores the bot's own comments", async () => {
    await githubRepo();
    const stub = fetchStub([GH_TOKEN, ...ghRoles({ alice: "write", dave: "read" })]);
    vi.stubGlobal("fetch", stub.fetch);

    expect((await sendGithub("issue_comment", issueComment(`/sentryward remember ${CONVENTION}`, "dave"))).body.outcome).toBe("not_allowed");
    const own = issueComment(`Drafted.\n/sentryward remember x\n<!-- sentryward:reply -->`, "alice", 502);
    expect((await sendGithub("issue_comment", own)).body.outcome).toBe("ignored");
    expect(await prisma.rememberRequest.count()).toBe(0);
  });

  it("queues a review and a request from one comment carrying both commands", async () => {
    await githubRepo();
    vi.stubGlobal(
      "fetch",
      fetchStub([
        GH_TOKEN,
        ...ghRoles(),
        { url: /\/repos\/acme\/web\/pulls\/42$/, body: { state: "open", title: "T", base: { sha: "b", ref: "main" }, head: { sha: "headnow" } } },
      ]).fetch,
    );

    const res = await sendGithub("issue_comment", issueComment(`/sentryward review\n/sentryward remember ${CONVENTION}`));

    expect(res.body).toMatchObject({ outcome: "queued", remember: "remember_queued" });
    expect(await prisma.reviewJob.count()).toBe(1);
    expect(await prisma.rememberRequest.count()).toBe(1);
  });

  it("answers a command on a diff line in its thread, and keeps it out of rule evidence and thread replies", async () => {
    const repo = await githubRepo();
    await enable();
    vi.stubGlobal("fetch", fetchStub([GH_TOKEN, ...ghRoles()]).fetch);

    const started = await sendGithub("pull_request_review_comment", diffComment(`/sentryward remember ${CONVENTION}`));
    const reply = await sendGithub("pull_request_review_comment", diffComment(`/sentryward remember ${CONVENTION}`, { id: 702, in_reply_to_id: 700 }));

    expect(started.body.outcome).toBe("remember_queued");
    expect(reply.body.outcome).toBe("remember_queued");
    expect(await prisma.rememberRequest.findMany({ orderBy: { commentId: "asc" } })).toMatchObject([
      { repositoryId: repo.id, commentId: "701", threadId: "701", file: "src/api/users.ts" },
      { commentId: "702", threadId: "700" },
    ]);
    expect(await prisma.reviewComment.count()).toBe(0);
    expect(await prisma.threadReply.count()).toBe(0);
  });

  it("queues requests from GitLab notes and diff notes, for developers only", async () => {
    const repo = await gitlabRepo();
    let level = 30;
    vi.stubGlobal(
      "fetch",
      fetchStub([
        {
          url: /\/projects\/77\/members\/all\/5$/,
          get body() {
            return { access_level: level };
          },
        },
      ]).fetch,
    );
    const note = (id: number, extra: Record<string, unknown> = {}) => ({
      object_kind: "note",
      user: { id: 5, username: "bob" },
      object_attributes: { id, noteable_type: "MergeRequest", note: `/sentryward remember ${CONVENTION}`, discussion_id: `d${id}`, ...extra },
      merge_request: { iid: 7, last_commit: { id: "glsha" } },
    });

    expect((await sendGitlab(repo.id, note(1))).body.outcome).toBe("remember_queued");
    expect((await sendGitlab(repo.id, note(2, { type: "DiffNote", position: { new_path: "app/models/user.rb" } }))).body.outcome).toBe(
      "remember_queued",
    );
    level = 20;
    expect((await sendGitlab(repo.id, note(3))).body.outcome).toBe("not_allowed");

    expect(await prisma.rememberRequest.findMany({ orderBy: { commentId: "asc" } })).toMatchObject([
      { commentId: "1", number: 7, threadId: null, actor: "bob" },
      { commentId: "2", threadId: "d2", file: "app/models/user.rb" },
    ]);
  });
});

describe("worker", () => {
  const credentials = async () => ({ keys: { anthropic: "k" }, baseUrls: {}, connections: { anthropic: { apiKey: "k" } } });

  const drafted = (rule: Record<string, unknown> = {}) => ({
    reason: "Reads the request as a layering rule.",
    rule: {
      id: "no-db-in-controllers",
      description: "Do not call the database from a controller. Use a repository instead.",
      severity: "minor",
      category: null,
      paths: ["src/controllers/**"],
      pattern: null,
      good: null,
      bad: null,
      ...rule,
    },
  });

  function fakeForge(overrides: Partial<Record<"replyToThread" | "upsertComment", (...args: unknown[]) => Promise<string>>> = {}) {
    const replyToThread = vi.fn(overrides.replyToThread ?? (async () => "r1"));
    const upsertComment = vi.fn(overrides.upsertComment ?? (async () => "c1"));
    return { forge: { replyToThread, upsertComment } as unknown as Forge, replyToThread, upsertComment };
  }

  function deps(answer: unknown, extra: Partial<RunRememberDeps> = {}) {
    const model = fakeModel({ remembered_rule: answer });
    const forge = fakeForge();
    const runDeps: RunRememberDeps = { adapterFor: () => forge.forge, generateFor: () => model.generate, credentialsFor: credentials, policyFor, ...extra };
    return { model, forge, runDeps };
  }

  async function queued(repositoryId: string, data: Partial<RememberRequest> = {}) {
    await prisma.rememberRequest.create({
      data: { repositoryId, number: 42, commentId: "701", threadId: "700", file: "src/api/users.ts", actor: "alice", text: CONVENTION, ...data },
    });
    return (await claimNextRemember())!;
  }

  it("drafts a pending suggestion and answers in the thread", async () => {
    const repo = await githubRepo();
    await enable();
    const { model, forge, runDeps } = deps(drafted());

    await runRemember(await queued(repo.id), runDeps);

    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]!.prompt).toContain(CONVENTION);
    expect(model.requests[0]!.prompt).toContain("github.com/acme/web#42 (on src/api/users.ts)");
    const suggestion = await prisma.ruleSuggestion.findFirstOrThrow();
    expect(suggestion).toMatchObject({ status: "pending", source: "command", repositoryId: repo.id, rule: { id: "no-db-in-controllers", paths: ["src/controllers/**"] } });
    expect(suggestion.rationale).toContain("Requested by @alice on github.com/acme/web#42");
    expect(suggestion.evidence).toMatchObject({ findingIds: [], commentIds: [], changes: 1, excerpts: [{ kind: "request", repositoryId: repo.id, number: 42, text: CONVENTION }] });
    expect(forge.replyToThread).toHaveBeenCalledOnce();
    const [target, threadId, body] = forge.replyToThread.mock.calls[0]! as [unknown, string, string];
    expect(target).toEqual({ project: "acme/web", number: 42 });
    expect(threadId).toBe("700");
    expect(body).toContain("`no-db-in-controllers`");
    expect(body).toContain("/rule-suggestions");
    expect(body).toContain("<!-- sentryward:reply -->");
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ status: "done", outcome: "drafted", suggestionId: suggestion.id, replyId: "r1" });
  });

  it("answers a command on the change itself with a comment keyed to it", async () => {
    const repo = await githubRepo();
    await enable();
    const { forge, runDeps } = deps(drafted());

    await runRemember(await queued(repo.id, { threadId: null, commentId: "501" }), runDeps);

    expect(forge.replyToThread).not.toHaveBeenCalled();
    const [ref, marker, body] = forge.upsertComment.mock.calls[0]! as [{ project: string; number: number }, string, string];
    expect(ref).toMatchObject({ project: "acme/web", number: 42 });
    expect(marker).toBe(rememberMarker("501"));
    expect(body).toContain(marker);
  });

  it("says suggestions are off without calling the model", async () => {
    const repo = await githubRepo();
    const { model, forge, runDeps } = deps(drafted());

    await runRemember(await queued(repo.id), runDeps);

    expect(model.requests).toHaveLength(0);
    expect(await prisma.ruleSuggestion.count()).toBe(0);
    expect(forge.replyToThread.mock.calls[0]![2]).toContain("Rule suggestions are turned off");
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ status: "done", outcome: "turned_off" });
  });

  it("answers with usage for a bare command", async () => {
    const repo = await githubRepo();
    await enable();
    const { model, forge, runDeps } = deps(drafted());

    await runRemember(await queued(repo.id, { text: "" }), runDeps);

    expect(model.requests).toHaveLength(0);
    expect(forge.replyToThread.mock.calls[0]![2]).toContain("/sentryward remember <convention>");
  });

  it("respects the privacy policy", async () => {
    const repo = await githubRepo();
    await enable();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { model, forge, runDeps } = deps(drafted(), {
      policyFor: async () => mergePolicy({ ...OPEN_LAYER, allowedProviders: ["ollama"], auditRetentionDays: null, retentionSource: null }, OPEN_LAYER),
    });

    await runRemember(await queued(repo.id), runDeps);

    expect(model.requests).toHaveLength(0);
    expect(forge.replyToThread.mock.calls[0]![2]).toContain("privacy settings");
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ outcome: "blocked" });
  });

  it("passes on the model's reason for declining", async () => {
    const repo = await githubRepo();
    await enable();
    const { forge, runDeps } = deps({ rule: null, reason: "this asks a question rather than stating a convention." });

    await runRemember(await queued(repo.id, { text: "why is this slow?" }), runDeps);

    expect(await prisma.ruleSuggestion.count()).toBe(0);
    expect(forge.replyToThread.mock.calls[0]![2]).toContain("No rule was drafted: this asks a question");
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ outcome: "declined", reason: "this asks a question rather than stating a convention." });
  });

  it("declines a rule an admin already discarded", async () => {
    const repo = await githubRepo();
    await enable();
    await prisma.ruleSuggestion.create({
      data: {
        workspaceId,
        status: "discarded",
        rule: { id: "no-db-in-controllers", description: "Do not call the database from a controller.", severity: "minor" },
        rationale: "r",
        evidence: { findingIds: [], commentIds: [], changes: 1, excerpts: [] },
        model: "m",
      },
    });
    const { forge, runDeps } = deps(drafted());

    await runRemember(await queued(repo.id), runDeps);

    expect(await prisma.ruleSuggestion.count({ where: { status: "pending" } })).toBe(0);
    expect(forge.replyToThread.mock.calls[0]![2]).toContain("already rejected");
  });

  it("renames a clashing id and drops a pattern RE2 refuses", async () => {
    const repo = await githubRepo();
    await prisma.workspace.update({
      where: { id: workspaceId },
      data: { ruleSuggestionsEnabled: true, reviewSettings: { llm: { connection: "anthropic" }, rules: [{ id: "no-db-in-controllers", description: "Something else entirely about logging.", severity: "minor" }] } },
    });
    const { runDeps } = deps(drafted({ pattern: "(a)\\1" }));

    await runRemember(await queued(repo.id), runDeps);

    const suggestion = await prisma.ruleSuggestion.findFirstOrThrow({ where: { source: "command" } });
    expect(suggestion.rule).toMatchObject({ id: "no-db-in-controllers-2" });
    expect(suggestion.rule).not.toHaveProperty("pattern");
  });

  it("limits requests per change and pending suggestions per workspace", async () => {
    const repo = await githubRepo();
    await enable();
    const earlier = new Date(Date.now() - 60_000);
    await prisma.rememberRequest.createMany({
      data: Array.from({ length: MAX_REQUESTS_PER_CHANGE }, (_, i) => ({
        repositoryId: repo.id, number: 42, commentId: `old${i}`, actor: "alice", text: "x", status: "done" as const, createdAt: earlier,
      })),
    });
    const first = deps(drafted());
    await runRemember(await queued(repo.id), first.runDeps);
    expect(first.model.requests).toHaveLength(0);
    expect(first.forge.replyToThread.mock.calls[0]![2]).toContain("try again tomorrow");

    await prisma.rememberRequest.deleteMany();
    await prisma.ruleSuggestion.createMany({
      data: Array.from({ length: MAX_PENDING_COMMAND_SUGGESTIONS }, (_, i) => ({
        workspaceId, source: "command" as const, rule: { id: `r${i}`, description: "d", severity: "minor" }, rationale: "r", evidence: {}, model: "m",
      })),
    });
    const second = deps(drafted());
    await runRemember(await queued(repo.id, { commentId: "800" }), second.runDeps);
    expect(second.model.requests).toHaveLength(0);
    expect(second.forge.replyToThread.mock.calls[0]![2]).toContain("too many rules waiting");
  });

  it("only answers on a rerun after the suggestion was saved", async () => {
    const repo = await githubRepo();
    await enable();
    const failing = fakeForge({ replyToThread: async () => { throw new Error("forge down"); } });
    const first = deps(drafted(), { adapterFor: () => failing.forge });
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const claimed = await queued(repo.id);
    await runRemember(claimed, first.runDeps);
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ status: "done", outcome: "drafted", replyId: null });
    expect((await prisma.rememberRequest.findFirst())!.error).toContain("forge down");

    // A worker that died after saving: the stored outcome is reused.
    await prisma.rememberRequest.update({ where: { id: claimed.id }, data: { status: "running" } });
    const second = deps(drafted());
    await runRemember((await prisma.rememberRequest.findFirst())!, second.runDeps);

    expect(second.model.requests).toHaveLength(0);
    expect(await prisma.ruleSuggestion.count()).toBe(1);
    expect(second.forge.replyToThread.mock.calls[0]![2]).toContain("`no-db-in-controllers`");
  });

  it("saves nothing when suggestions are turned off during the model call", async () => {
    const repo = await githubRepo();
    await enable();
    const { model, forge, runDeps } = deps(drafted());
    const generate: typeof model.generate = async (req) => {
      const res = await request(app).put("/api/rule-suggestions/settings").set("Cookie", cookie).send({ enabled: false, minEvidence: 5, excludedReviewers: [] });
      expect(res.status).toBe(200);
      return model.generate(req);
    };

    await runRemember(await queued(repo.id), { ...runDeps, generateFor: () => generate });

    expect(await prisma.ruleSuggestion.count()).toBe(0);
    expect(forge.replyToThread.mock.calls[0]![2]).toContain("turned off");
  });
});

describe("privacy", () => {
  it("turning suggestions off deletes requests and the request excerpts", async () => {
    const repo = await githubRepo();
    await enable();
    await prisma.rememberRequest.create({ data: { repositoryId: repo.id, number: 42, commentId: "1", actor: "alice", text: CONVENTION, status: "done" } });
    await prisma.ruleSuggestion.create({
      data: {
        workspaceId,
        source: "command",
        rule: { id: "x", description: "d", severity: "minor" },
        rationale: "r",
        evidence: { findingIds: [], commentIds: [], changes: 1, excerpts: [{ kind: "request", repository: "github.com/acme/web", number: 42, file: "", text: CONVENTION }] },
        model: "m",
      },
    });

    const res = await request(app).put("/api/rule-suggestions/settings").set("Cookie", cookie).send({ enabled: false, minEvidence: 5, excludedReviewers: [] });

    expect(res.status).toBe(200);
    expect(await prisma.rememberRequest.count()).toBe(0);
    expect((await prisma.ruleSuggestion.findFirstOrThrow()).evidence).toMatchObject({ excerpts: [] });
  });

  it("retention deletes requests past the cutoff", async () => {
    const repo = await githubRepo();
    const old = new Date(Date.now() - 40 * 86_400_000);
    await prisma.rememberRequest.createMany({
      data: [
        { repositoryId: repo.id, number: 42, commentId: "1", actor: "alice", text: "old", status: "done", createdAt: old },
        { repositoryId: repo.id, number: 42, commentId: "2", actor: "alice", text: "new", status: "done" },
      ],
    });

    expect(await pruneRuleHistory(30, { workspaceIds: [workspaceId] })).toMatchObject({ comments: 1 });
    expect(await prisma.rememberRequest.findMany({ select: { text: true } })).toEqual([{ text: "new" }]);
  });

  it("lists suggestions with their source", async () => {
    await prisma.ruleSuggestion.create({
      data: { workspaceId, source: "command", rule: { id: "x", description: "d", severity: "minor" }, rationale: "r", evidence: { findingIds: [], commentIds: [], changes: 1, excerpts: [] }, model: "m" },
    });

    const res = await request(app).get("/api/rule-suggestions").set("Cookie", cookie);

    expect(res.status).toBe(200);
    expect(res.body.suggestions).toMatchObject([{ source: "command" }]);
  });
});
