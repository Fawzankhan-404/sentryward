import { createHmac } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/app.ts";
import type { RememberRequest } from "../src/generated/prisma/client.ts";
import { encrypt } from "../src/lib/crypto.ts";
import { prisma } from "../src/lib/prisma.ts";
import { ForgeError } from "../src/review/forge/http.ts";
import { parseRememberCommand, REMEMBER_COMMAND } from "../src/lib/webhook.ts";
import type { Forge } from "../src/services/forge.ts";
import { mergePolicy, OPEN_LAYER, policyFor } from "../src/services/privacyPolicy.ts";
import { executeRemember } from "../src/worker/executeRemember.ts";
import { claimNextRemember, recoverStaleRemembers } from "../src/worker/rememberQueue.ts";
import { pruneRuleHistory } from "../src/worker/retention.ts";
import { rememberMarker, runRemember, type RunRememberDeps } from "../src/worker/runRemember.ts";
import { fetchStub } from "./helpers/fetchStub.ts";
import { waitForLockWaiter, waitForRowLockWaiter } from "./helpers/locks.ts";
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

const issueComment = (body: string, login = "alice", id = 501, extra: Record<string, unknown> = {}) => ({
  action: "created",
  installation: { id: 55 },
  repository: { id: 900 },
  issue: { number: 42, pull_request: {} },
  comment: { id, body, author_association: "MEMBER", user: { login, type: "User" }, ...extra },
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
    // A longer command name, and the two words split across lines, are not it.
    expect(parseRememberCommand("/sentryward remember-me please")).toBeNull();
    expect(parseRememberCommand("/sentryward remember.this")).toBeNull();
    expect(parseRememberCommand("/sentryward\nremember this")).toBeNull();
    // The convention may still start on the next line.
    expect(parseRememberCommand("/sentryward remember\nUse the logger.")).toBe("Use the logger.");
    // A colon or comma right after the command separates it, and is dropped.
    expect(parseRememberCommand("/sentryward remember: Use the logger.")).toBe("Use the logger.");
    expect(parseRememberCommand("/sentryward remember, Use the logger.")).toBe("Use the logger.");
    expect(parseRememberCommand("/sentryward remember:")).toBe("");
    expect(REMEMBER_COMMAND.test("/sentryward review")).toBe(false);
  });

  it("caps the text at a rule description's length", () => {
    expect(parseRememberCommand(`/sentryward remember ${"x".repeat(1500)}`)).toHaveLength(1000);
  });

  it("never cuts a character in half at the cap", () => {
    // The cap lands between the halves of the emoji's surrogate pair.
    const text = parseRememberCommand(`/sentryward remember ${"x".repeat(999)}\u{1F600}tail`)!;
    expect(text).toBe("x".repeat(999));
    expect(encodeURIComponent(text)).toBe("x".repeat(999)); // throws on a lone surrogate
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

  it("drops NUL from a request and its file instead of failing the delivery", async () => {
    await githubRepo();
    await enable();
    vi.stubGlobal("fetch", fetchStub([GH_TOKEN, ...ghRoles()]).fetch);

    const issue = await sendGithub("issue_comment", issueComment(`/sentryward remember Never\u0000 call the database`));
    const diff = await sendGithub("pull_request_review_comment", diffComment(`/sentryward remember ${CONVENTION}`, { path: "src/api/us\u0000ers.ts" }));

    expect(issue.body.outcome).toBe("remember_queued");
    expect(diff.body.outcome).toBe("remember_queued");
    expect(await prisma.rememberRequest.findMany({ orderBy: { commentId: "asc" }, select: { text: true, file: true } })).toEqual([
      { text: "Never call the database", file: null },
      { text: CONVENTION, file: "src/api/users.ts" },
    ]);
  });

  it("still queues the review when a comment carrying both commands holds NUL", async () => {
    await githubRepo();
    await enable();
    vi.stubGlobal(
      "fetch",
      fetchStub([
        GH_TOKEN,
        ...ghRoles(),
        { url: /\/repos\/acme\/web\/pulls\/42$/, body: { state: "open", title: "T", base: { sha: "b", ref: "main" }, head: { sha: "headnow" } } },
      ]).fetch,
    );

    const res = await sendGithub("issue_comment", issueComment(`/sentryward review\n/sentryward remember Never\u0000 call the database`));

    expect(res.body).toMatchObject({ outcome: "queued", remember: "remember_queued" });
    expect(await prisma.reviewJob.count()).toBe(1);
    expect(await prisma.rememberRequest.findMany({ select: { text: true } })).toEqual([{ text: "Never call the database" }]);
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
      { repositoryId: repo.id, commentId: "review:701", threadId: "701", file: "src/api/users.ts" },
      { commentId: "review:702", threadId: "700" },
    ]);
    expect(await prisma.reviewComment.count()).toBe(0);
  });

  it("keeps a command in one of Sentryward's threads out of the reply queue", async () => {
    const repo = await githubRepo();
    await enable();
    await prisma.finding.create({
      data: {
        repositoryId: repo.id, number: 42, fingerprint: "0123456789abcdef", title: "Raw SQL", file: "src/api/users.ts",
        startLine: 9, severity: "major", category: "bug", kind: "issue", changeTitle: "Users",
      },
    });
    vi.stubGlobal(
      "fetch",
      fetchStub([
        GH_TOKEN,
        ...ghRoles(),
        {
          url: /\/repos\/acme\/web\/pulls\/comments\/700$/,
          body: { id: 700, body: "**Bug**\n<!-- sentryward:fp=0123456789abcdef -->", user: { login: "sentryward-test[bot]" } },
        },
      ]).fetch,
    );

    // The thread is Sentryward's: an ordinary question there is the reply queue's.
    const question = await sendGithub("pull_request_review_comment", diffComment("Why is this a bug?", { id: 702, in_reply_to_id: 700 }));
    expect(question.body.outcome).toBe("queued");
    expect(await prisma.threadReply.count()).toBe(1);

    const command = await sendGithub("pull_request_review_comment", diffComment(`/sentryward remember ${CONVENTION}`, { id: 703, in_reply_to_id: 700 }));
    expect(command.body.outcome).toBe("remember_queued");
    expect(await prisma.threadReply.count()).toBe(1);
    expect(await prisma.rememberRequest.findMany()).toMatchObject([{ commentId: "review:703", threadId: "700" }]);
  });

  it("keeps an issue comment and a review comment with the same id apart", async () => {
    await githubRepo();
    await enable();
    vi.stubGlobal("fetch", fetchStub([GH_TOKEN, ...ghRoles()]).fetch);

    // GitHub numbers the two kinds separately, so both can be 701.
    expect((await sendGithub("issue_comment", issueComment(`/sentryward remember ${CONVENTION}`, "alice", 701))).body.outcome).toBe("remember_queued");
    expect((await sendGithub("pull_request_review_comment", diffComment(`/sentryward remember ${CONVENTION}`))).body.outcome).toBe("remember_queued");

    expect((await prisma.rememberRequest.findMany({ orderBy: { commentId: "asc" } })).map((row) => row.commentId)).toEqual(["701", "review:701"]);
  });

  it("records an excluded reviewer's command without its text", async () => {
    await githubRepo();
    await prisma.workspace.update({
      where: { id: workspaceId },
      data: { ruleSuggestionsEnabled: true, ruleSuggestionsExcludedReviewers: ["ALICE"], reviewSettings: { llm: { connection: "anthropic" } } },
    });
    vi.stubGlobal("fetch", fetchStub([GH_TOKEN, ...ghRoles()]).fetch);

    expect((await sendGithub("issue_comment", issueComment(`/sentryward remember ${CONVENTION}`))).body.outcome).toBe("remember_queued");

    expect(await prisma.rememberRequest.findMany()).toMatchObject([{ actor: "alice", text: "", outcome: "excluded", status: "queued" }]);
  });

  it("skips a comment written before the retention period", async () => {
    await githubRepo();
    await enable();
    vi.stubGlobal("fetch", fetchStub([GH_TOKEN, ...ghRoles()]).fetch);
    // Older than the 90-day history window: a redelivery after retention
    // deleted the request must not bring its words back.
    const old = new Date(Date.now() - 100 * 86_400_000).toISOString();

    const res = await sendGithub("issue_comment", issueComment(`/sentryward remember ${CONVENTION}`, "alice", 501, { created_at: old }));

    expect(res.body.outcome).toBe("skipped");
    expect(await prisma.rememberRequest.count()).toBe(0);
  });

  it("stores when the comment was written", async () => {
    await githubRepo();
    await enable();
    vi.stubGlobal("fetch", fetchStub([GH_TOKEN, ...ghRoles()]).fetch);
    const written = new Date(Date.now() - 2 * 86_400_000);

    await sendGithub("issue_comment", issueComment(`/sentryward remember ${CONVENTION}`, "alice", 501, { created_at: written.toISOString() }));

    expect((await prisma.rememberRequest.findFirstOrThrow()).createdAt.toISOString()).toBe(written.toISOString());
  });

  // The documented limit, as a literal: a change to it must change this test.
  it("allows 5 requests per change a day, decided as they arrive", async () => {
    await githubRepo();
    await enable();
    vi.stubGlobal("fetch", fetchStub([GH_TOKEN, ...ghRoles()]).fetch);

    for (let id = 501; id <= 506; id++) {
      expect((await sendGithub("issue_comment", issueComment(`/sentryward remember ${CONVENTION}`, "alice", id))).body.outcome).toBe("remember_queued");
    }

    const rows = await prisma.rememberRequest.findMany({ orderBy: { commentId: "asc" } });
    expect(rows.map((row) => row.outcome)).toEqual([null, null, null, null, null, "limited"]);
    // A limited request keeps no text: it is never sent anywhere.
    expect(rows[5]).toMatchObject({ text: "", reason: "This change already asked to remember 5 conventions today; try again tomorrow." });
  });

  it("admits exactly 5 of 6 requests that arrive at once", async () => {
    await githubRepo();
    await enable();
    vi.stubGlobal("fetch", fetchStub([GH_TOKEN, ...ghRoles()]).fetch);
    // Hold the change's lock so every delivery queues on it, then let go.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    const repo = await prisma.repository.findFirstOrThrow();
    const holder = prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`remember:${repo.id}`}::text), ${42}::int)`;
      locked();
      await held;
    });
    await lockTaken;

    const deliveries = Array.from({ length: 6 }, (_, i) => sendGithub("issue_comment", issueComment(`/sentryward remember ${CONVENTION}`, "alice", 601 + i)).then((res) => res));
    await waitForLockWaiter();
    release();
    await holder;
    await Promise.all(deliveries);

    const outcomes = (await prisma.rememberRequest.findMany({ select: { outcome: true } })).map((row) => row.outcome);
    expect(outcomes.filter((outcome) => outcome === null)).toHaveLength(5);
    expect(outcomes.filter((outcome) => outcome === "limited")).toHaveLength(1);
  });

  it("does not count requests intake refused toward the per-change limit", async () => {
    await githubRepo();
    await prisma.workspace.update({
      where: { id: workspaceId },
      data: { ruleSuggestionsEnabled: true, ruleSuggestionsExcludedReviewers: ["bob"], reviewSettings: { llm: { connection: "anthropic" } } },
    });
    vi.stubGlobal("fetch", fetchStub([GH_TOKEN, ...ghRoles({ alice: "write", bob: "write" })]).fetch);

    for (let id = 511; id <= 515; id++) {
      await sendGithub("issue_comment", issueComment(`/sentryward remember ${CONVENTION}`, "bob", id));
    }
    await sendGithub("issue_comment", issueComment(`/sentryward remember ${CONVENTION}`, "alice", 516));

    const rows = await prisma.rememberRequest.findMany({ orderBy: { commentId: "asc" }, select: { actor: true, outcome: true } });
    expect(rows.filter((row) => row.actor === "bob").map((row) => row.outcome)).toEqual(Array(5).fill("excluded"));
    expect(rows.find((row) => row.actor === "alice")).toEqual({ actor: "alice", outcome: null });
  });

  it("counts requests by when they were admitted, not when their comment was written", async () => {
    await githubRepo();
    await enable();
    vi.stubGlobal("fetch", fetchStub([GH_TOKEN, ...ghRoles()]).fetch);
    // Late deliveries of comments written days ago, still inside retention.
    const written = new Date(Date.now() - 3 * 86_400_000).toISOString();

    for (let id = 521; id <= 526; id++) {
      await sendGithub("issue_comment", issueComment(`/sentryward remember ${CONVENTION}`, "alice", id, { created_at: written }));
    }

    const rows = await prisma.rememberRequest.findMany({ orderBy: { commentId: "asc" }, select: { outcome: true, admittedAt: true } });
    expect(rows.map((row) => row.outcome)).toEqual([null, null, null, null, null, "limited"]);
    expect(rows[5]!.admittedAt).toBeNull();
  });

  it("stops counting requests admitted more than a day ago", async () => {
    const repo = await githubRepo();
    await enable();
    vi.stubGlobal("fetch", fetchStub([GH_TOKEN, ...ghRoles()]).fetch);
    const dayAndHourAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await prisma.rememberRequest.createMany({
      data: Array.from({ length: 5 }, (_, i) => ({
        repositoryId: repo.id, number: 42, commentId: String(531 + i), actor: "alice", text: "", status: "done" as const, outcome: "drafted", createdAt: dayAndHourAgo, admittedAt: dayAndHourAgo,
      })),
    });

    expect((await sendGithub("issue_comment", issueComment(`/sentryward remember ${CONVENTION}`, "alice", 536))).body.outcome).toBe("remember_queued");

    expect(await prisma.rememberRequest.findFirstOrThrow({ where: { commentId: "536" } })).toMatchObject({ outcome: null, text: CONVENTION });
  });

  it("counts admitted requests whatever the worker decided for them", async () => {
    const repo = await githubRepo();
    await enable();
    vi.stubGlobal("fetch", fetchStub([GH_TOKEN, ...ghRoles()]).fetch);
    const now = new Date();
    // A model decline, the pending limit reached after the model call, and
    // suggestions turned off mid-run: each was admitted, so each counts.
    const decided = [
      { outcome: "declined" },
      { outcome: "declined" },
      { outcome: "limited", reason: "This workspace has too many rules waiting for an admin; try again once some are reviewed." },
      { outcome: "turned_off" },
      { outcome: "blocked" },
    ];
    await prisma.rememberRequest.createMany({
      data: decided.map((row, i) => ({ repositoryId: repo.id, number: 42, commentId: String(541 + i), actor: "alice", text: "", status: "done" as const, admittedAt: now, ...row })),
    });

    await sendGithub("issue_comment", issueComment(`/sentryward remember ${CONVENTION}`, "alice", 546));

    expect(await prisma.rememberRequest.findFirstOrThrow({ where: { commentId: "546" } })).toMatchObject({ outcome: "limited", text: "" });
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

  function fakeForge(overrides: Partial<Record<"upsertThreadReply" | "upsertComment", (...args: unknown[]) => Promise<string>>> = {}) {
    const upsertThreadReply = vi.fn(overrides.upsertThreadReply ?? (async () => "r1"));
    const upsertComment = vi.fn(overrides.upsertComment ?? (async () => "c1"));
    return { forge: { upsertThreadReply, upsertComment } as unknown as Forge, upsertThreadReply, upsertComment };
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
    expect(forge.upsertThreadReply).toHaveBeenCalledOnce();
    const [target, threadId, marker, body] = forge.upsertThreadReply.mock.calls[0]! as [unknown, string, string, string];
    expect(marker).toBe(rememberMarker("701"));
    expect(body).toContain(marker);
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

    expect(forge.upsertThreadReply).not.toHaveBeenCalled();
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
    expect(forge.upsertThreadReply.mock.calls[0]![3]).toContain("Rule suggestions are turned off");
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
    expect(forge.upsertThreadReply.mock.calls[0]![3]).toContain("Rule suggestions are turned off");
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ status: "done", outcome: "turned_off", text: "" });
  });

  it("answers with usage for a bare command", async () => {
    const repo = await githubRepo();
    await enable();
    const { model, forge, runDeps } = deps(drafted());

    await runRemember(await queued(repo.id, { text: "" }), runDeps);

    expect(model.requests).toHaveLength(0);
    expect(forge.upsertThreadReply.mock.calls[0]![3]).toContain("/sentryward remember <convention>");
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
    const body = forge.upsertThreadReply.mock.calls[0]![3] as string;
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
    const body = forge.upsertThreadReply.mock.calls[0]![3] as string;
    expect(body).toContain("No rule was drafted");
    expect(body).not.toContain("asks a question");
    // Nor kept: it could quote the request, and would outlive its text.
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ outcome: "declined", reason: null });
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
    expect(forge.upsertThreadReply.mock.calls[0]![3]).toContain("No rule was drafted");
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
    expect(forge.upsertThreadReply.mock.calls[0]![3]).toContain("No rule was drafted");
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
    expect(forge.upsertThreadReply.mock.calls[0]![3]).toContain("No rule was drafted");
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

  // The documented limit, as a literal: a change to it must change this test.
  const pendingCommandSuggestions = (count: number, offset = 0) =>
    prisma.ruleSuggestion.createMany({
      data: Array.from({ length: count }, (_, i) => ({
        workspaceId, source: "command" as const, rule: { id: `r${i + offset}`, description: "d", severity: "minor" }, rationale: "r", evidence: {}, model: "m",
      })),
    });

  it("answers a request limited on arrival without calling the model", async () => {
    const repo = await githubRepo();
    await enable();
    const { model, forge, runDeps } = deps(drafted());

    await runRemember(
      await queued(repo.id, { text: "", outcome: "limited", reason: "This change already asked to remember 5 conventions today; try again tomorrow." }),
      runDeps,
    );

    expect(model.requests).toHaveLength(0);
    expect(forge.upsertThreadReply.mock.calls[0]![3]).toContain("already asked to remember 5 conventions today");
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
    expect(next.forge.upsertThreadReply.mock.calls[0]![3]).toContain("too many rules waiting");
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
    expect(forge.upsertThreadReply.mock.calls[0]![3]).toContain("too many rules waiting");
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ outcome: "limited" });
  });

  it("does not let a rule in another repository cover the request", async () => {
    const repo = await githubRepo();
    await enable();
    const other = await prisma.repository.create({
      data: { connectionId: repo.connectionId, provider: "github", host: "github.com", fullPath: "acme/api", externalId: "901", defaultBranch: "main", enabled: true, followGlobal: false,
        settings: { rules: [{ id: "layering", description: "Do not call the database from a controller.", severity: "minor" }] } },
    });
    const { model, runDeps } = deps(drafted());

    await runRemember(await queued(repo.id), runDeps);

    expect(other.id).not.toBe(repo.id);
    // Neither the prompt nor the checks count it.
    expect(model.requests[0]!.prompt).not.toContain("layering");
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ outcome: "drafted" });
  });

  it("declines a rule this repository's own settings already state", async () => {
    const repo = await githubRepo();
    await enable();
    await prisma.repository.update({
      where: { id: repo.id },
      data: { followGlobal: false, settings: { rules: [{ id: "layering", description: "Do not call the database from a controller.", severity: "minor" }] } },
    });
    const { runDeps } = deps(drafted());

    await runRemember(await queued(repo.id), runDeps);

    expect(await prisma.ruleSuggestion.count()).toBe(0);
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ outcome: "declined", reason: "an existing or pending rule already covers this one." });
  });

  it("does not let a folder rule cover a draft for files outside it", async () => {
    const repo = await githubRepo();
    await enable();
    await prisma.repository.update({
      where: { id: repo.id },
      data: {
        followGlobal: false,
        directories: [{ path: "packages/billing", settings: { rules: [{ id: "layering", description: "Do not call the database from a controller.", severity: "minor" }] } }],
      },
    });
    const { runDeps } = deps(drafted());

    await runRemember(await queued(repo.id), runDeps);

    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ outcome: "drafted" });
  });

  it("lets a folder rule cover a draft for files inside it", async () => {
    const repo = await githubRepo();
    await enable();
    await prisma.repository.update({
      where: { id: repo.id },
      data: {
        followGlobal: false,
        directories: [{ path: "packages/billing", settings: { rules: [{ id: "layering", description: "Do not call the database from a controller.", severity: "minor" }] } }],
      },
    });
    const { runDeps } = deps(drafted({ paths: ["packages/billing/src/controllers/**"] }));

    await runRemember(await queued(repo.id), runDeps);

    expect(await prisma.ruleSuggestion.count()).toBe(0);
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ outcome: "declined", reason: "an existing or pending rule already covers this one." });
  });

  it("shows the model where a path-limited rule applies", async () => {
    const repo = await githubRepo();
    await enable();
    await prisma.repository.update({
      where: { id: repo.id },
      data: { followGlobal: false, settings: { rules: [{ id: "layering", description: "Do not call the database from a controller.", severity: "minor", paths: ["src/api/**"] }] } },
    });
    const { model, runDeps } = deps(drafted({ paths: [] }));

    await runRemember(await queued(repo.id), runDeps);

    expect(model.requests[0]!.prompt).toContain("- layering: Do not call the database from a controller. (only in: src/api/**)");
    expect(model.requests[0]!.system).toContain('marked "only in"');
    // Limited to src/api, it does not cover a draft for every file.
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ outcome: "drafted" });
  });

  it("drops a request whose comment passed the retention period while queued", async () => {
    const repo = await githubRepo();
    await enable();
    const { model, forge, runDeps } = deps(drafted(), {
      policyFor: async () => mergePolicy({ ...OPEN_LAYER, retentionDays: 1, auditRetentionDays: null, retentionSource: null }, OPEN_LAYER),
    });

    await runRemember(await queued(repo.id, { createdAt: new Date(Date.now() - 2 * 86_400_000) }), runDeps);

    expect(model.requests).toHaveLength(0);
    expect(forge.upsertThreadReply).not.toHaveBeenCalled();
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ status: "skipped", outcome: null, text: "", file: null, error: "Past the retention period" });
  });

  it("keeps the turned-off outcome saved during the model call when the model then declines", async () => {
    const repo = await githubRepo();
    await enable();
    const { model, forge, runDeps } = deps({ reason: "Not a convention.", rule: null });
    const generate: typeof model.generate = async (req) => {
      const res = await request(app).put("/api/rule-suggestions/settings").set("Cookie", cookie).send({ enabled: false, minEvidence: 5, excludedReviewers: [] });
      expect(res.status).toBe(200);
      return model.generate(req);
    };

    await runRemember(await queued(repo.id), { ...runDeps, generateFor: () => generate });

    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ status: "done", outcome: "turned_off", text: "" });
    expect(forge.upsertThreadReply.mock.calls[0]![3]).toContain("Rule suggestions are turned off");
  });

  it("does not post once the request is no longer this run's claim", async () => {
    const repo = await githubRepo();
    await enable();
    const { forge, runDeps } = deps(drafted());
    const claimed = await queued(repo.id, { outcome: "declined" });
    // Recovered and claimed again by another worker meanwhile.
    await prisma.rememberRequest.update({ where: { id: claimed.id }, data: { attempts: claimed.attempts + 1 } });

    await runRemember(claimed, runDeps);

    expect(forge.upsertThreadReply).not.toHaveBeenCalled();
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ status: "running", replyId: null });
  });

  it("waits longest before retrying an answer the forge rate-limited", async () => {
    const repo = await githubRepo();
    await enable();
    const failing = fakeForge({ upsertThreadReply: async () => { throw new ForgeError(403, "API rate limit exceeded", { rateLimited: true }); } });
    const { runDeps } = deps(drafted(), { adapterFor: () => failing.forge });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const before = Date.now();

    await runRemember(await queued(repo.id), runDeps);

    const row = await prisma.rememberRequest.findFirstOrThrow();
    expect(row).toMatchObject({ status: "queued", error: "Could not post the answer: Error, status 403, rate limited" });
    expect(row.nextAttemptAt!.getTime()).toBeGreaterThanOrEqual(before + 15 * 60_000);
  });

  it("answers an excluded reviewer without calling the model", async () => {
    const repo = await githubRepo();
    await enable();
    const claimed = await queued(repo.id);
    await prisma.workspace.update({ where: { id: workspaceId }, data: { ruleSuggestionsExcludedReviewers: ["Alice"] } });
    const { model, forge, runDeps } = deps(drafted());

    await runRemember(claimed, runDeps);

    expect(model.requests).toHaveLength(0);
    // Generic: the change's readers are not told who the workspace excludes.
    expect(forge.upsertThreadReply.mock.calls[0]![3]).toContain("No rule was drafted from this request.");
    expect(forge.upsertThreadReply.mock.calls[0]![3]).not.toContain("account");
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ status: "done", outcome: "excluded", text: "" });
  });

  it("saves nothing when the author is excluded during the model call", async () => {
    const repo = await githubRepo();
    await enable();
    const { model, forge, runDeps } = deps(drafted());
    const generate: typeof model.generate = async (req) => {
      const res = await request(app).put("/api/rule-suggestions/settings").set("Cookie", cookie).send({ enabled: true, minEvidence: 5, excludedReviewers: ["alice"] });
      expect(res.status).toBe(200);
      return model.generate(req);
    };

    await runRemember(await queued(repo.id), { ...runDeps, generateFor: () => generate });

    expect(await prisma.ruleSuggestion.count()).toBe(0);
    // Generic: the change's readers are not told who the workspace excludes.
    expect(forge.upsertThreadReply.mock.calls[0]![3]).toContain("No rule was drafted from this request.");
    expect(forge.upsertThreadReply.mock.calls[0]![3]).not.toContain("account");
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ status: "done", outcome: "excluded", text: "" });
  });

  it("posts the saved outcome after a worker crash, without drafting again", async () => {
    const repo = await githubRepo();
    await enable();
    const suggestion = await prisma.ruleSuggestion.create({
      data: { workspaceId, repositoryId: repo.id, source: "command", rule: { id: "x", description: "d", severity: "minor" }, rationale: "r", evidence: {}, model: "m" },
    });
    const stale = new Date(Date.now() - 60 * 60 * 1000);
    await prisma.rememberRequest.createMany({
      data: [
        // Drafted, then the worker died before answering.
        { repositoryId: repo.id, number: 42, commentId: "701", threadId: "700", actor: "alice", text: CONVENTION, status: "running", attempts: 1, lockedAt: stale, outcome: "drafted", suggestionId: suggestion.id },
        // Out of attempts (WORKER_MAX_ATTEMPTS is 3 by default).
        { repositoryId: repo.id, number: 42, commentId: "702", threadId: "700", actor: "alice", text: CONVENTION, status: "running", attempts: 3, lockedAt: stale },
      ],
    });

    expect(await recoverStaleRemembers(60_000, 3)).toBe(2);
    expect(await prisma.rememberRequest.findFirst({ where: { commentId: "702" } })).toMatchObject({ status: "failed", error: "Worker stopped responding" });

    const { model, forge, runDeps } = deps(drafted());
    const claimed = (await claimNextRemember())!;
    expect(claimed).toMatchObject({ commentId: "701", attempts: 2 });
    await runRemember(claimed, { ...runDeps, generateFor: () => { throw new Error("the model must not be called"); } });

    expect(model.requests).toHaveLength(0);
    expect(await prisma.ruleSuggestion.count()).toBe(1);
    expect(forge.upsertThreadReply.mock.calls[0]![3]).toContain("Drafted a rule");
    expect(await prisma.rememberRequest.findFirst({ where: { commentId: "701" } })).toMatchObject({ status: "done", replyId: "r1" });
    expect(await claimNextRemember()).toBeNull();
  });

  it("edits a thread answer posted by a run that was recovered, instead of answering twice", async () => {
    const repo = await githubRepo();
    await enable();
    // One thread on a forge that finds a reply by its marker, as both adapters do.
    const thread: { id: string; body: string }[] = [];
    let recoverDuringPost = true;
    const upsertThreadReply = vi.fn(async (_target: unknown, _threadId: string, marker: string, body: string) => {
      const existing = thread.find((reply) => reply.body.includes(marker));
      if (existing) {
        existing.body = body;
        return existing.id;
      }
      thread.push({ id: `r${thread.length + 1}`, body });
      if (recoverDuringPost) {
        // The worker stalled after posting; recovery requeued the request
        // before this run could finish it.
        recoverDuringPost = false;
        await prisma.rememberRequest.updateMany({ data: { status: "queued", lockedAt: null } });
      }
      return thread.at(-1)!.id;
    });
    const forge = { upsertThreadReply, upsertComment: vi.fn() } as unknown as Forge;
    const { model, runDeps } = deps(drafted(), { adapterFor: () => forge });

    const first = await queued(repo.id);
    await runRemember(first, runDeps);
    // Not finished by the run that lost its claim.
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ status: "queued", replyId: null });

    await runRemember((await claimNextRemember())!, runDeps);

    expect(model.requests).toHaveLength(1);
    expect(upsertThreadReply).toHaveBeenCalledTimes(2);
    expect(thread).toHaveLength(1);
    expect(thread[0]!.body).toContain("Drafted a rule");
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ status: "done", replyId: "r1", attempts: 2 });
  });

  it("retries an answer that could not be posted, without drafting again", async () => {
    const repo = await githubRepo();
    await enable();
    const failing = fakeForge({ upsertThreadReply: async () => { throw new Error("forge down"); } });
    const first = deps(drafted(), { adapterFor: () => failing.forge });
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const before = Date.now();
    await runRemember(await queued(repo.id), first.runDeps);
    const requeued = await prisma.rememberRequest.findFirstOrThrow();
    expect(requeued).toMatchObject({ status: "queued", outcome: "drafted", replyId: null, attempts: 1 });
    // Stored and logged by kind only, as a failed run is.
    expect(requeued.error).toBe("Could not post the answer: Error");
    const logged = vi.mocked(console.error).mock.calls.flat();
    expect(logged.some((arg) => arg instanceof Error)).toBe(false);
    expect(logged.join(" ")).not.toContain("forge down");
    // Not claimable again at once: it waits out a backoff first.
    expect(requeued.nextAttemptAt!.getTime()).toBeGreaterThanOrEqual(before + 60_000);
    expect(await claimNextRemember()).toBeNull();
    await prisma.rememberRequest.update({ where: { id: requeued.id }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });

    const second = deps(drafted());
    await runRemember((await claimNextRemember())!, second.runDeps);

    expect(second.model.requests).toHaveLength(0);
    expect(await prisma.ruleSuggestion.count()).toBe(1);
    expect(second.forge.upsertThreadReply.mock.calls[0]![3]).toContain("Drafted a rule");
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ status: "done", replyId: "r1", error: null, attempts: 2 });
  });

  it("stops retrying an answer once out of attempts", async () => {
    const repo = await githubRepo();
    await enable();
    const failing = fakeForge({ upsertThreadReply: async () => { throw new Error("forge down"); } });
    const { runDeps } = deps(drafted(), { adapterFor: () => failing.forge });
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const claimed = await queued(repo.id);
    // The last attempt WORKER_MAX_ATTEMPTS (3 by default) allows.
    await prisma.rememberRequest.update({ where: { id: claimed.id }, data: { attempts: 3 } });
    await runRemember({ ...claimed, attempts: 3 }, runDeps);

    const row = await prisma.rememberRequest.findFirstOrThrow();
    expect(row).toMatchObject({ status: "done", outcome: "drafted", replyId: null, error: "Could not post the answer: Error" });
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
    expect(forge.upsertThreadReply.mock.calls[0]![3]).toContain("turned off");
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
    expect(forge.upsertThreadReply.mock.calls[0]![3]).toContain("turned off");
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
    expect(forge.upsertThreadReply.mock.calls[0]![3]).toContain("turned off");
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
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ status: "failed", outcome: null, error: "RememberTimeout" });
    // Logged by class only: an error object may carry the request body.
    const logged = vi.mocked(console.error).mock.calls.flat();
    expect(logged.some((arg) => arg instanceof Error)).toBe(false);
    expect(logged.join(" ")).toContain("RememberTimeout");
    expect(logged.join(" ")).not.toContain(CONVENTION);

    release();
    await expect(background).rejects.toThrow();
    expect(await prisma.ruleSuggestion.count()).toBe(0);
    expect(forge.upsertThreadReply).not.toHaveBeenCalled();
    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ status: "failed", outcome: null });
  });

  it("records a failed run by its error's kind, never its message", async () => {
    const repo = await githubRepo();
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await executeRemember(await queued(repo.id), async () => {
      throw Object.assign(new Error(`Bad request: ${CONVENTION}`), { name: "APICallError", statusCode: 500 });
    });

    const row = (await prisma.rememberRequest.findFirst())!;
    expect(row).toMatchObject({ status: "failed", error: "APICallError, status 500" });
    expect(row.error).not.toContain(CONVENTION);
    // Nor logged: neither the error object nor its message.
    const logged = vi.mocked(console.error).mock.calls.flat();
    expect(logged.some((arg) => arg instanceof Error)).toBe(false);
    expect(logged.join(" ")).not.toContain(CONVENTION);
    expect(logged.join(" ")).toContain("APICallError, status 500");
  });
});

describe("privacy", () => {
  it("turning suggestions off blanks requests, keeps their rows, and drops the request excerpts", async () => {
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
    // The row is the comment's receipt: a redelivery must still find it.
    expect(await prisma.rememberRequest.findMany({ select: { status: true, text: true, outcome: true } })).toEqual([{ status: "done", text: "", outcome: "turned_off" }]);
    expect((await prisma.ruleSuggestion.findFirstOrThrow()).evidence).toMatchObject({ excerpts: [] });
  });

  it("a redelivery after suggestions are turned off and on again queues nothing", async () => {
    await githubRepo();
    await enable();
    vi.stubGlobal("fetch", fetchStub([GH_TOKEN, ...ghRoles()]).fetch);
    expect((await sendGithub("issue_comment", issueComment(`/sentryward remember ${CONVENTION}`))).body.outcome).toBe("remember_queued");
    for (const enabled of [false, true]) {
      const res = await request(app).put("/api/rule-suggestions/settings").set("Cookie", cookie).send({ enabled, minEvidence: 5, excludedReviewers: [] });
      expect(res.status).toBe(200);
    }

    expect((await sendGithub("issue_comment", issueComment(`/sentryward remember ${CONVENTION}`))).body.outcome).toBe("duplicate");
    expect(await prisma.rememberRequest.findMany({ select: { text: true, outcome: true } })).toEqual([{ text: "", outcome: "turned_off" }]);
  });

  it("excluding a reviewer blanks their requests and drops the excerpts quoting them", async () => {
    const repo = await githubRepo();
    await enable();
    const suggestion = await prisma.ruleSuggestion.create({
      data: {
        workspaceId,
        source: "command",
        rule: { id: "x", description: "d", severity: "minor" },
        rationale: "r",
        evidence: { findingIds: [], commentIds: [], changes: 1, excerpts: [{ kind: "request", repository: "github.com/acme/web", number: 42, file: "", text: CONVENTION }] },
        model: "m",
      },
    });
    await prisma.rememberRequest.createMany({
      data: [
        { repositoryId: repo.id, number: 42, commentId: "1", actor: "Alice", text: CONVENTION, status: "done", outcome: "drafted", suggestionId: suggestion.id },
        { repositoryId: repo.id, number: 42, commentId: "2", actor: "alice", text: CONVENTION, status: "queued" },
        { repositoryId: repo.id, number: 42, commentId: "3", actor: "bob", text: CONVENTION, status: "queued" },
      ],
    });

    const res = await request(app).put("/api/rule-suggestions/settings").set("Cookie", cookie).send({ enabled: true, minEvidence: 5, excludedReviewers: ["ALICE"] });

    expect(res.status).toBe(200);
    expect(await prisma.rememberRequest.findMany({ orderBy: { commentId: "asc" }, select: { text: true, outcome: true } })).toEqual([
      { text: "", outcome: "drafted" },
      { text: "", outcome: "excluded" },
      { text: CONVENTION, outcome: null },
    ]);
    expect((await prisma.ruleSuggestion.findFirstOrThrow()).evidence).toMatchObject({ excerpts: [] });
  });

  it("removing a repository strips a suggestion linked only through its request", async () => {
    const repo = await githubRepo();
    await enable();
    vi.stubGlobal("fetch", fetchStub([]).fetch);
    const suggestion = await prisma.ruleSuggestion.create({
      data: {
        workspaceId,
        repositoryId: repo.id,
        status: "approved",
        source: "command",
        rule: { id: "x", description: "d", severity: "minor" },
        rationale: "r",
        evidence: { findingIds: [], commentIds: [], changes: 1, excerpts: [{ kind: "request", repositoryId: repo.id, repository: "github.com/acme/web", number: 42, file: "", text: CONVENTION }] },
        model: "m",
      },
    });
    await prisma.rememberRequest.create({
      data: { repositoryId: repo.id, number: 42, commentId: "1", actor: "alice", text: CONVENTION, status: "done", outcome: "drafted", suggestionId: suggestion.id },
    });

    const res = await request(app).delete(`/api/repos/${repo.id}`).set("Cookie", cookie);

    expect(res.status).toBe(204);
    expect(await prisma.rememberRequest.count()).toBe(0);
    expect(await prisma.ruleSuggestion.findUniqueOrThrow({ where: { id: suggestion.id } })).toMatchObject({ status: "approved", evidence: { excerpts: [] } });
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
    // A queued one is decided now, so the worker answers it as turned off.
    expect(await prisma.rememberRequest.findMany({ orderBy: { commentId: "asc" }, select: { status: true, text: true, outcome: true } })).toEqual([
      { status: "running", text: "", outcome: "turned_off" },
      { status: "queued", text: "", outcome: "turned_off" },
    ]);
  });

  it("turning suggestions off forgets a request claimed while it runs", async () => {
    const repo = await githubRepo();
    await enable();
    await prisma.rememberRequest.create({ data: { repositoryId: repo.id, number: 42, commentId: "1", actor: "alice", text: CONVENTION } });
    // The claim lands while the turn-off waits on the row: hold the request
    // row, let the turn-off reach it, then claim and let go.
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
    await waitForRowLockWaiter();
    releaseRow();
    await holder;
    const res = await turnOff;

    expect(res.status).toBe(200);
    expect(await prisma.rememberRequest.findMany({ select: { status: true, text: true, outcome: true } })).toEqual([{ status: "running", text: "", outcome: "turned_off" }]);
  });

  it("turning suggestions off keeps an outcome the worker decided while it waited, and still forgets the text", async () => {
    const repo = await githubRepo();
    await enable();
    await prisma.rememberRequest.create({ data: { repositoryId: repo.id, number: 42, commentId: "1", actor: "alice", text: CONVENTION } });
    // The worker decides the request while holding its row, so the turn-off's
    // first update (undecided requests only) misses it and the second, which
    // only blanks text, must catch it.
    let releaseRow!: () => void;
    const rowHeld = new Promise<void>((resolve) => (releaseRow = resolve));
    let rowLocked!: () => void;
    const locked = new Promise<void>((resolve) => (rowLocked = resolve));
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM remember_requests FOR UPDATE`;
      rowLocked();
      await rowHeld;
      await tx.rememberRequest.updateMany({ data: { status: "running", attempts: 1, outcome: "declined" } });
    });
    await locked;

    const turnOff = request(app).put("/api/rule-suggestions/settings").set("Cookie", cookie).send({ enabled: false, minEvidence: 5, excludedReviewers: [] }).then((res) => res);
    await waitForRowLockWaiter();
    releaseRow();
    await holder;
    const res = await turnOff;

    expect(res.status).toBe(200);
    expect(await prisma.rememberRequest.findMany({ select: { text: true, outcome: true } })).toEqual([{ text: "", outcome: "declined" }]);
  });

  it("retention forgets a request's words past the cutoff and keeps a receipt to the history window", async () => {
    const repo = await githubRepo();
    const old = new Date(Date.now() - 40 * 86_400_000);
    const ancient = new Date(Date.now() - 100 * 86_400_000);
    await prisma.rememberRequest.createMany({
      data: [
        { repositoryId: repo.id, number: 42, commentId: "1", actor: "alice", file: "src/a.ts", text: "old", status: "done", outcome: "declined", createdAt: old },
        { repositoryId: repo.id, number: 42, commentId: "2", actor: "alice", text: "new", status: "done" },
        { repositoryId: repo.id, number: 42, commentId: "3", actor: "alice", text: "", status: "done", outcome: "turned_off", createdAt: ancient },
      ],
    });

    expect(await pruneRuleHistory(30, { workspaceIds: [workspaceId] })).toMatchObject({ comments: 2 });
    expect(await prisma.rememberRequest.findMany({ orderBy: { commentId: "asc" }, select: { commentId: true, text: true, actor: true, file: true } })).toEqual([
      { commentId: "1", text: "", actor: "", file: null },
      { commentId: "2", text: "new", actor: "alice", file: null },
    ]);
    // A receipt is not counted again on the next pass.
    expect(await pruneRuleHistory(30, { workspaceIds: [workspaceId] })).toMatchObject({ comments: 0 });
  });

  it("a redelivery of a comment whose words retention forgot stays a duplicate after retention is lengthened", async () => {
    await githubRepo();
    await enable();
    vi.stubGlobal("fetch", fetchStub([GH_TOKEN, ...ghRoles()]).fetch);
    const written = new Date(Date.now() - 40 * 86_400_000).toISOString();
    // Retention ran with a 30-day period; the workspace's period is now the
    // default (the 90-day window), under which intake accepts this comment.
    await sendGithub("issue_comment", issueComment(`/sentryward remember ${CONVENTION}`, "alice", 501, { created_at: written }));
    await prisma.rememberRequest.updateMany({ data: { status: "done" } });

    await pruneRuleHistory(30, { workspaceIds: [workspaceId] });
    const res = await sendGithub("issue_comment", issueComment(`/sentryward remember ${CONVENTION}`, "alice", 501, { created_at: written }));

    expect(res.body.outcome).toBe("duplicate");
    expect(await prisma.rememberRequest.findMany({ select: { text: true } })).toEqual([{ text: "" }]);
  });

  it("retention closes a request still waiting past the cutoff instead of leaving it blank in the queue", async () => {
    const repo = await githubRepo();
    await prisma.rememberRequest.create({
      data: { repositoryId: repo.id, number: 42, commentId: "1", actor: "alice", text: CONVENTION, createdAt: new Date(Date.now() - 40 * 86_400_000) },
    });

    await pruneRuleHistory(30, { workspaceIds: [workspaceId] });

    expect(await prisma.rememberRequest.findFirst()).toMatchObject({ status: "skipped", outcome: null, text: "", error: "Past the retention period" });
    expect(await claimNextRemember()).toBeNull();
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
