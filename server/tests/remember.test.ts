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
import { executeRemember } from "../src/worker/executeRemember.ts";
import { claimNextRemember } from "../src/worker/rememberQueue.ts";
import { pruneRuleHistory } from "../src/worker/retention.ts";
import { runRemember, type RunRememberDeps } from "../src/worker/runRemember.ts";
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
    await enable();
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

  it("records a command without its text while suggestions are off", async () => {
    const repo = await githubRepo();
    vi.stubGlobal("fetch", fetchStub([GH_TOKEN, ...ghRoles()]).fetch);

    const res = await sendGithub("issue_comment", issueComment(`/sentryward remember ${CONVENTION}`));

    expect(res.body.outcome).toBe("remember_queued");
    expect(await prisma.rememberRequest.findMany()).toMatchObject([
      { repositoryId: repo.id, commentId: "501", text: "", outcome: "turned_off", status: "queued" },
    ]);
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
    // The rationale outlives the request and its excerpt, so it names no one.
    expect(suggestion.rationale).toBe("Requested with /sentryward remember.");
    expect(suggestion.evidence).toMatchObject({ findingIds: [], commentIds: [], changes: 1, excerpts: [{ kind: "request", repositoryId: repo.id, number: 42, text: CONVENTION }] });
    expect(forge.replyToThread).toHaveBeenCalledOnce();
    const [target, threadId, body] = forge.replyToThread.mock.calls[0]! as [unknown, string, string];
    expect(target).toEqual({ project: "acme/web", number: 42 });
    expect(threadId).toBe("700");
    expect(body).toContain("Drafted a rule");
    expect(body).toContain("/rule-suggestions");
    // Fixed text only: the model saw rules from every repository in the workspace.
    expect(body).not.toContain("no-db-in-controllers");
    expect(body).not.toContain("Do not call the database");
    expect(body).not.toContain("layering rule");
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
    expect(marker).toBe("<!-- sentryward:remember=501 -->");
    expect(body).toContain(marker);
  });

  it("says suggestions are off without calling the model", async () => {
    const repo = await githubRepo();
    const { model, forge, runDeps } = deps(drafted());

    await runRemember(await queued(repo.id), runDeps);

    expect(model.requests).toHaveLength(0);
    expect(await prisma.ruleSuggestion.count()).toBe(0);
    expect(forge.replyToThread.mock.calls[0]![2]).toContain("Rule suggestions are turned off");
    // Queued while suggestions were off: the row stays for the answer, the words do not.
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ status: "done", outcome: "turned_off", text: "" });
  });

  it("answers a request recorded while suggestions were off, even once they are on", async () => {
    const repo = await githubRepo();
    await enable();
    const { model, forge, runDeps } = deps(drafted());

    await runRemember(await queued(repo.id, { text: "", outcome: "turned_off" }), runDeps);

    expect(model.requests).toHaveLength(0);
    expect(await prisma.ruleSuggestion.count()).toBe(0);
    expect(forge.replyToThread.mock.calls[0]![2]).toContain("Rule suggestions are turned off");
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ status: "done", outcome: "turned_off", text: "" });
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
    const body = forge.replyToThread.mock.calls[0]![2] as string;
    expect(body).toContain("privacy settings do not allow");
    expect(body).not.toContain("turned off");
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ outcome: "blocked" });
  });

  it("keeps the model's reason for declining off the change", async () => {
    const repo = await githubRepo();
    await enable();
    const { forge, runDeps } = deps({ rule: null, reason: "this asks a question rather than stating a convention." });

    await runRemember(await queued(repo.id, { text: "why is this slow?" }), runDeps);

    expect(await prisma.ruleSuggestion.count()).toBe(0);
    const body = forge.replyToThread.mock.calls[0]![2] as string;
    expect(body).toContain("No rule was drafted");
    expect(body).not.toContain("asks a question");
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
    expect(forge.replyToThread.mock.calls[0]![2]).toContain("No rule was drafted");
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ outcome: "declined", reason: "an admin already rejected a rule like this one." });
  });

  it("declines a rule an admin discarded during the model call, rather than renaming it", async () => {
    const repo = await githubRepo();
    await enable();
    const { model, forge, runDeps } = deps(drafted());
    const generate: typeof model.generate = async (req) => {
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
      return model.generate(req);
    };

    await runRemember(await queued(repo.id), { ...runDeps, generateFor: () => generate });

    expect(await prisma.ruleSuggestion.count({ where: { status: "pending" } })).toBe(0);
    expect(forge.replyToThread.mock.calls[0]![2]).toContain("No rule was drafted");
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ outcome: "declined" });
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
    // Only the invalid part goes: dropping the paths too would widen the rule.
    expect(suggestion.rule).toMatchObject({ paths: ["src/controllers/**"] });
  });

  it("declines a rule an existing one already states, under another id", async () => {
    const repo = await githubRepo();
    await prisma.workspace.update({
      where: { id: workspaceId },
      data: {
        ruleSuggestionsEnabled: true,
        reviewSettings: { llm: { connection: "anthropic" }, rules: [{ id: "layering", description: "Do not call the database from a controller.", severity: "minor" }] },
      },
    });
    const { model, forge, runDeps } = deps(drafted());

    await runRemember(await queued(repo.id), runDeps);

    expect(model.requests).toHaveLength(1);
    expect(await prisma.ruleSuggestion.count()).toBe(0);
    expect(forge.replyToThread.mock.calls[0]![2]).toContain("No rule was drafted");
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ outcome: "declined", reason: "an existing or pending rule already covers this one." });
  });

  it("declines a rule that became pending during the model call, rather than renaming it", async () => {
    const repo = await githubRepo();
    await enable();
    const { model, runDeps } = deps(drafted());
    const generate: typeof model.generate = async (req) => {
      await prisma.ruleSuggestion.create({
        data: {
          workspaceId,
          source: "command",
          rule: { id: "no-db-in-controllers", description: "Do not call the database from a controller.", severity: "minor" },
          rationale: "r",
          evidence: { findingIds: [], commentIds: [], changes: 1, excerpts: [] },
          model: "m",
        },
      });
      return model.generate(req);
    };

    await runRemember(await queued(repo.id), { ...runDeps, generateFor: () => generate });

    expect(await prisma.ruleSuggestion.count()).toBe(1);
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ outcome: "declined", reason: "an existing or pending rule already covers this one." });
  });

  // The documented limits, as literals: a change to either must change this test.
  const oldRequests = (repositoryId: string, count: number) =>
    prisma.rememberRequest.createMany({
      data: Array.from({ length: count }, (_, i) => ({
        repositoryId, number: 42, commentId: `old${i}`, actor: "alice", text: "x", status: "done" as const, createdAt: new Date(Date.now() - 60_000),
      })),
    });
  const pendingCommandSuggestions = (count: number, offset = 0) =>
    prisma.ruleSuggestion.createMany({
      data: Array.from({ length: count }, (_, i) => ({
        workspaceId, source: "command" as const, rule: { id: `r${i + offset}`, description: "d", severity: "minor" }, rationale: "r", evidence: {}, model: "m",
      })),
    });

  it("allows 5 requests per change a day", async () => {
    const repo = await githubRepo();
    await enable();
    await oldRequests(repo.id, 4);
    const fifth = deps(drafted());
    await runRemember(await queued(repo.id), fifth.runDeps);
    expect(fifth.model.requests).toHaveLength(1);

    const sixth = deps(drafted());
    await runRemember(await queued(repo.id, { commentId: "702" }), sixth.runDeps);
    expect(sixth.model.requests).toHaveLength(0);
    expect(sixth.forge.replyToThread.mock.calls[0]![2]).toContain("already asked to remember 5 conventions today");
  });

  it("admits one of two requests made at the same moment as the fifth", async () => {
    const repo = await githubRepo();
    await enable();
    await oldRequests(repo.id, 4);
    const at = new Date();
    await prisma.rememberRequest.createMany({
      data: ["801", "802"].map((commentId) => ({ repositoryId: repo.id, number: 42, commentId, threadId: "700", actor: "alice", text: CONVENTION, createdAt: at })),
    });
    const claimed = [(await claimNextRemember())!, (await claimNextRemember())!];
    const { model, runDeps } = deps(drafted());
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    // Both runs are past their count before either saves.
    const generate: typeof model.generate = async (req) => {
      calls++;
      await held;
      return model.generate(req);
    };

    const runs = claimed.map((r) => runRemember(r, { ...runDeps, generateFor: () => generate }));
    await vi.waitFor(async () => {
      expect(calls + (await prisma.rememberRequest.count({ where: { outcome: "limited" } }))).toBe(2);
    });
    release();
    await Promise.all(runs);

    expect(await prisma.ruleSuggestion.count({ where: { source: "command" } })).toBe(1);
    const outcomes = await prisma.rememberRequest.findMany({ where: { commentId: { in: ["801", "802"] } }, select: { outcome: true } });
    expect(outcomes.map((row) => row.outcome).sort()).toEqual(["drafted", "limited"]);
  });

  it("allows 20 pending command suggestions per workspace", async () => {
    const repo = await githubRepo();
    await enable();
    await pendingCommandSuggestions(19);
    const twentieth = deps(drafted());
    await runRemember(await queued(repo.id), twentieth.runDeps);
    expect(twentieth.model.requests).toHaveLength(1);
    expect(await prisma.ruleSuggestion.count({ where: { status: "pending", source: "command" } })).toBe(20);

    const next = deps(drafted());
    await runRemember(await queued(repo.id, { commentId: "800" }), next.runDeps);
    expect(next.model.requests).toHaveLength(0);
    expect(next.forge.replyToThread.mock.calls[0]![2]).toContain("too many rules waiting");
  });

  it("counts pending suggestions again when saving", async () => {
    const repo = await githubRepo();
    await enable();
    await pendingCommandSuggestions(19);
    const { model, forge, runDeps } = deps(drafted());
    // Another request saved its suggestion while this one waited on the model.
    const generate: typeof model.generate = async (req) => {
      await pendingCommandSuggestions(1, 100);
      return model.generate(req);
    };

    await runRemember(await queued(repo.id), { ...runDeps, generateFor: () => generate });

    expect(await prisma.ruleSuggestion.count({ where: { status: "pending", source: "command" } })).toBe(20);
    expect(forge.replyToThread.mock.calls[0]![2]).toContain("too many rules waiting");
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ outcome: "limited" });
  });

  it("retries an answer that could not be posted, without drafting again", async () => {
    const repo = await githubRepo();
    await enable();
    const failing = fakeForge({ replyToThread: async () => { throw new Error("forge down"); } });
    const first = deps(drafted(), { adapterFor: () => failing.forge });
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await runRemember(await queued(repo.id), first.runDeps);
    const requeued = await prisma.rememberRequest.findFirstOrThrow();
    expect(requeued).toMatchObject({ status: "queued", outcome: "drafted", replyId: null, attempts: 1 });
    expect(requeued.error).toContain("forge down");

    const second = deps(drafted());
    await runRemember((await claimNextRemember())!, second.runDeps);

    expect(second.model.requests).toHaveLength(0);
    expect(await prisma.ruleSuggestion.count()).toBe(1);
    expect(second.forge.replyToThread.mock.calls[0]![2]).toContain("Drafted a rule");
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ status: "done", replyId: "r1", error: null, attempts: 2 });
  });

  it("stops retrying an answer once out of attempts", async () => {
    const repo = await githubRepo();
    await enable();
    const failing = fakeForge({ replyToThread: async () => { throw new Error("forge down"); } });
    const { runDeps } = deps(drafted(), { adapterFor: () => failing.forge });
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const claimed = await queued(repo.id);
    // The last attempt WORKER_MAX_ATTEMPTS (3 by default) allows.
    await prisma.rememberRequest.update({ where: { id: claimed.id }, data: { attempts: 3 } });
    await runRemember({ ...claimed, attempts: 3 }, runDeps);

    const row = await prisma.rememberRequest.findFirstOrThrow();
    expect(row).toMatchObject({ status: "done", outcome: "drafted", replyId: null });
    expect(row.error).toContain("forge down");
    expect(await prisma.ruleSuggestion.count()).toBe(1);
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
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ status: "done", outcome: "turned_off", text: "" });
  });

  it("saves nothing when suggestions are turned off and on again during the model call", async () => {
    const repo = await githubRepo();
    await enable();
    const { model, forge, runDeps } = deps(drafted());
    const generate: typeof model.generate = async (req) => {
      for (const enabled of [false, true]) {
        const res = await request(app).put("/api/rule-suggestions/settings").set("Cookie", cookie).send({ enabled, minEvidence: 5, excludedReviewers: [] });
        expect(res.status).toBe(200);
      }
      return model.generate(req);
    };

    await runRemember(await queued(repo.id), { ...runDeps, generateFor: () => generate });

    expect(await prisma.ruleSuggestion.count()).toBe(0);
    expect(forge.replyToThread.mock.calls[0]![2]).toContain("turned off");
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ status: "done", outcome: "turned_off", text: "" });
  });

  it("aborts the model call once suggestions are turned off", async () => {
    const repo = await githubRepo();
    await enable();
    const { model, forge, runDeps } = deps(drafted());
    let aborted = false;
    const generate: typeof model.generate = async (req) => {
      await prisma.workspace.update({ where: { id: workspaceId }, data: { ruleSuggestionsEnabled: false } });
      // Answers only when cancelled, as a slow model would be.
      return new Promise((_, reject) => {
        req.abortSignal?.addEventListener("abort", () => {
          aborted = true;
          reject(req.abortSignal!.reason);
        });
      });
    };

    await runRemember(await queued(repo.id), { ...runDeps, generateFor: () => generate, checkIntervalMs: 10 });

    expect(aborted).toBe(true);
    expect(await prisma.ruleSuggestion.count()).toBe(0);
    expect(forge.replyToThread.mock.calls[0]![2]).toContain("turned off");
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ outcome: "turned_off", text: "" });
  });

  it("saves nothing from a run that outlived its bound", async () => {
    const repo = await githubRepo();
    await enable();
    const { model, forge, runDeps } = deps(drafted());
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    // Ignores the abort, as a call stuck past it would.
    const generate: typeof model.generate = async (req) => {
      await held;
      return model.generate({ ...req, abortSignal: undefined });
    };
    let background: Promise<void> | undefined;

    await executeRemember(
      await queued(repo.id),
      (r, signal) => (background = runRemember(r, { ...runDeps, generateFor: () => generate }, signal)),
      20,
      20,
    );
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ status: "failed", outcome: null });
    // Logged by class only: an error object may carry the request body.
    const logged = vi.mocked(console.error).mock.calls.flat();
    expect(logged.some((arg) => arg instanceof Error)).toBe(false);
    expect(logged.join(" ")).toContain("RememberTimeout");
    expect(logged.join(" ")).not.toContain(CONVENTION);

    release();
    await expect(background).rejects.toThrow();
    expect(await prisma.ruleSuggestion.count()).toBe(0);
    expect(forge.replyToThread).not.toHaveBeenCalled();
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ status: "failed", outcome: null });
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

  it("turning suggestions off blanks a running request's text and keeps its row", async () => {
    const repo = await githubRepo();
    await enable();
    await prisma.rememberRequest.createMany({
      data: [
        { repositoryId: repo.id, number: 42, commentId: "1", actor: "alice", text: CONVENTION, status: "running" },
        { repositoryId: repo.id, number: 42, commentId: "2", actor: "alice", text: CONVENTION, status: "queued" },
      ],
    });

    const res = await request(app).put("/api/rule-suggestions/settings").set("Cookie", cookie).send({ enabled: false, minEvidence: 5, excludedReviewers: [] });

    expect(res.status).toBe(200);
    expect(await prisma.rememberRequest.findMany({ select: { status: true, text: true } })).toEqual([{ status: "running", text: "" }]);
  });

  it("turning suggestions off forgets a request claimed while it runs", async () => {
    const repo = await githubRepo();
    await enable();
    await prisma.rememberRequest.create({ data: { repositoryId: repo.id, number: 42, commentId: "1", actor: "alice", text: CONVENTION } });
    // The claim lands between the turn-off's delete and its blanking: hold
    // the request row, let the turn-off start, then claim and let go.
    let releaseRow!: () => void;
    const rowHeld = new Promise<void>((resolve) => (releaseRow = resolve));
    let rowLocked!: () => void;
    const locked = new Promise<void>((resolve) => (rowLocked = resolve));
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM remember_requests FOR UPDATE`;
      rowLocked();
      await rowHeld;
      await tx.rememberRequest.updateMany({ data: { status: "running", attempts: 1 } });
    });
    await locked;

    const turnOff = request(app).put("/api/rule-suggestions/settings").set("Cookie", cookie).send({ enabled: false, minEvidence: 5, excludedReviewers: [] }).then((res) => res);
    // Long enough for the turn-off to reach the held row.
    await new Promise((resolve) => setTimeout(resolve, 200));
    releaseRow();
    await holder;
    const res = await turnOff;

    expect(res.status).toBe(200);
    expect(await prisma.rememberRequest.findMany({ select: { status: true, text: true } })).toEqual([{ status: "running", text: "" }]);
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
