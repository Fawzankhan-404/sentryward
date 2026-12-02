import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { app } from "../src/app.ts";
import { prisma } from "../src/lib/prisma.ts";
import type { ReviewResult } from "../src/review/core/models.ts";
import { findingLifecycle, findingTransitions, syncFindings, threadOperations, type KnownFinding } from "../src/worker/syncFindings.ts";
import { sampleResult } from "./helpers/result.ts";
import { createUser } from "./helpers/users.ts";

let cookie: string;
let workspaceId: string;
let repoId: string;
let base: ReviewResult;

async function createRepo(owner: string, fullPath = "team/web") {
  const connection = await prisma.forgeConnection.create({
    data: { workspaceId: owner, provider: "gitlab", host: "gitlab.com", kind: "token", accountLogin: "dev" },
  });
  const repo = await prisma.repository.create({
    data: {
      connectionId: connection.id,
      provider: "gitlab",
      host: "gitlab.com",
      fullPath,
      externalId: fullPath,
      defaultBranch: "main",
      enabled: true,
    },
  });
  return repo.id;
}

// Stores the result as the worker would, so the finding endpoint can read it back.
async function job(repositoryId: string, number: number, result: ReviewResult) {
  return prisma.reviewJob.create({
    data: { repositoryId, number, headSha: "head", trigger: "manual", status: "completed", result },
  });
}

async function sync(result: ReviewResult, options: { author?: string; repositoryId?: string; number?: number } = {}) {
  const repositoryId = options.repositoryId ?? repoId;
  const number = options.number ?? 7;
  const { id } = await job(repositoryId, number, result);
  await syncFindings({ repositoryId, number, jobId: id, author: options.author ?? "alice", result });
  return id;
}

const rows = () => prisma.finding.findMany({ where: { repositoryId: repoId }, orderBy: { title: "asc" } });
const byTitle = async (title: string) => (await rows()).find((row) => row.title === title)!;

beforeEach(async () => {
  await prisma.workspace.deleteMany();
  await prisma.user.deleteMany();
  const created = await createUser();
  cookie = created.cookie;
  workspaceId = created.workspace.id;
  repoId = await createRepo(workspaceId);
  base ??= await sampleResult();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("syncFindings", () => {
  it("records every finding of a run as open, with the author and the run", async () => {
    const jobId = await sync(base);
    const stored = await rows();
    expect(stored).toHaveLength(new Set(base.findings.map((f) => f.fingerprint)).size);
    expect(stored.every((row) => row.state === "open" && row.author === "alice" && row.lastJobId === jobId)).toBe(true);
    expect(stored[0]!.changeTitle).toBe(base.change.title);
  });

  it("records the model that raised each finding, and keeps it on ignored rows", async () => {
    const first = await sync(base);
    const [dismissed, kept] = await rows();
    expect(dismissed!.model).toBe(base.findings[0]!.model);
    expect(dismissed!.model).toBeTruthy();
    await prisma.finding.update({ where: { id: dismissed!.id }, data: { state: "ignored", ignoreReason: "false_positive" } });

    // A later run on another model repeats both findings: only the open one
    // moves to it, so the dismissal stays with the model that was dismissed.
    const second = await sync({ ...base, findings: base.findings.map((f) => ({ ...f, model: "openai/gpt-x" })) });
    expect(await byTitle(dismissed!.title)).toMatchObject({ model: dismissed!.model, lastJobId: first, state: "ignored" });
    expect(await byTitle(kept!.title)).toMatchObject({ model: "openai/gpt-x", lastJobId: second });
  });

  it("records the rule of a rule finding, and no analyzer's rule id", async () => {
    const [first, second, third, ...rest] = base.findings;
    await sync({
      ...base,
      findings: [
        { ...first!, source: "rule", ruleId: "no-db-in-controllers", model: undefined, confidence: 1 },
        { ...second!, source: "rule", ruleId: "thin-controllers", confidence: 0.6 },
        { ...third!, source: "tool", tool: "eslint", ruleId: "no-unused-vars", model: undefined },
        ...rest,
      ],
    });
    // A pattern match has no confidence of its own; a model that found a violation does.
    expect(await byTitle(first!.title)).toMatchObject({ ruleId: "no-db-in-controllers", confidence: null });
    expect(await byTitle(second!.title)).toMatchObject({ ruleId: "thin-controllers", confidence: 0.6 });
    expect((await byTitle(third!.title)).ruleId).toBeNull();
  });

  it("records the confidence a model reported, none for a tool finding, and keeps it on ignored rows", async () => {
    const [first, second, ...rest] = base.findings;
    await sync({
      ...base,
      findings: [{ ...first!, confidence: 0.72 }, { ...second!, source: "tool", tool: "eslint", confidence: 1 }, ...rest],
    });
    expect((await byTitle(first!.title)).confidence).toBe(0.72);
    expect((await byTitle(second!.title)).confidence).toBeNull();

    const dismissed = await byTitle(first!.title);
    await prisma.finding.update({ where: { id: dismissed.id }, data: { state: "ignored", ignoreReason: "false_positive" } });
    await sync({ ...base, findings: base.findings.map((f) => ({ ...f, confidence: 0.3 })) });
    expect((await byTitle(first!.title)).confidence).toBe(0.72);
  });

  it("keeps the confidence first reported, and fills one only while it is missing", async () => {
    const [first, second, ...rest] = base.findings;
    await sync({ ...base, findings: [{ ...first!, confidence: 0.95 }, { ...second!, confidence: 0.6 }, ...rest] });
    // A row backfilled with nothing to go on.
    await prisma.finding.update({ where: { id: (await byTitle(second!.title)).id }, data: { confidence: null } });

    await sync({ ...base, findings: [{ ...first!, confidence: 0.55 }, { ...second!, confidence: 0.4 }, ...rest] });
    expect((await byTitle(first!.title)).confidence).toBe(0.95);
    expect((await byTitle(second!.title)).confidence).toBe(0.4);

    // Reopening is the same finding again, not a new claim.
    await sync({ ...base, findings: [second!, ...rest] });
    await sync({ ...base, findings: [{ ...first!, confidence: 0.2 }, second!, ...rest] });
    expect(await byTitle(first!.title)).toMatchObject({ lifecycle: "reopened", confidence: 0.95 });
  });

  it("resolves a finding a later run no longer reports, and reopens it if it returns", async () => {
    await sync(base);
    const [gone, ...rest] = base.findings;
    await sync({ ...base, findings: rest });
    expect((await byTitle(gone!.title)).state).toBe("resolved");
    expect((await byTitle(gone!.title)).resolvedAt).not.toBeNull();

    await sync(base);
    const back = await byTitle(gone!.title);
    expect(back.state).toBe("open");
    expect(back.resolvedAt).toBeNull();
  });

  it("does not resolve findings in a file the run did not review", async () => {
    await sync(base);
    const file = base.findings[0]!.file;
    await sync({
      ...base,
      status: "partial",
      findings: base.findings.filter((f) => f.file !== file),
      coverage: { ...base.coverage, reviewedFiles: base.coverage.reviewedFiles.filter((f) => f !== file) },
    });
    expect((await rows()).every((row) => row.state === "open")).toBe(true);
  });

  it("keeps an ignored finding ignored", async () => {
    await sync(base);
    const target = base.findings[0]!;
    await prisma.finding.updateMany({ where: { fingerprint: target.fingerprint }, data: { state: "ignored" } });
    await sync(base);
    await sync({ ...base, findings: base.findings.slice(1) });
    expect((await byTitle(target.title)).state).toBe("ignored");
  });

  it("stores the fingerprints merged into a finding, and keeps them when a later run merges less", async () => {
    const [target, ...rest] = base.findings;
    await sync({ ...base, findings: [{ ...target!, mergedFingerprints: ["b", "a"] }, ...rest] });
    expect((await byTitle(target!.title)).mergedFingerprints).toEqual(["a", "b"]);
    await prisma.finding.updateMany({ where: { fingerprint: target!.fingerprint }, data: { state: "ignored" } });
    // A dismissal must keep suppressing every twin, whatever later runs merge.
    await sync({ ...base, findings: [{ ...target!, mergedFingerprints: ["c"] }, ...rest] });
    await sync(base);
    expect((await byTitle(target!.title)).mergedFingerprints).toEqual(["a", "b", "c"]);
    expect((await byTitle(rest[0]!.title)).mergedFingerprints).toEqual([]);
  });

  it("ignores a failed run", async () => {
    await sync({ ...base, status: "failed" });
    expect(await rows()).toHaveLength(0);
  });
});

describe("findingTransitions", () => {
  const row = (fingerprint: string, state: string, file: string): KnownFinding => ({
    fingerprint,
    state,
    file,
    title: `Finding ${fingerprint}`,
    startLine: 1,
    severity: "minor",
    category: "bug",
    kind: "potential_issue",
  });

  it("resolves open findings no longer reported in a reviewed file and reopens returning ones", () => {
    const [kept, back] = base.findings;
    const file = base.findings[0]!.file;
    const existing = [
      row(kept!.fingerprint, "open", kept!.file),
      row(back!.fingerprint, "resolved", back!.file),
      row("ffffffffffffffff", "open", file),
      row("eeeeeeeeeeeeeeee", "open", "gone/from/the/change.ts"),
      row("dddddddddddddddd", "ignored", file),
    ];
    expect(findingTransitions(existing, base)).toEqual({
      resolved: ["ffffffffffffffff", "eeeeeeeeeeeeeeee"],
      reopened: [back!.fingerprint],
    });
  });

  it("leaves a finding this run folded into another open, and a resolved one resolved", () => {
    const [kept] = base.findings;
    const file = kept!.file;
    const merged = { ...base, findings: [{ ...kept!, mergedFingerprints: ["ffffffffffffffff", "eeeeeeeeeeeeeeee"] }, ...base.findings.slice(1)] };
    const existing = [row("ffffffffffffffff", "open", file), row("eeeeeeeeeeeeeeee", "resolved", file)];
    expect(findingTransitions(existing, merged)).toEqual({ resolved: [], reopened: [] });
    expect(findingLifecycle(existing, merged)!.gone).toEqual([]);
  });

  it("says nothing about a file the run skipped, or for a failed run", () => {
    const file = base.findings[0]!.file;
    const existing = [row("ffffffffffffffff", "open", file)];
    const skipped = { ...base, coverage: { ...base.coverage, reviewedFiles: base.coverage.reviewedFiles.filter((f) => f !== file) } };
    expect(findingTransitions(existing, skipped).resolved).toEqual([]);
    expect(findingTransitions(existing, { ...base, status: "failed" })).toEqual({ resolved: [], reopened: [] });
  });

  it("resolves a finding in a skipped file once it moved to a file the change adds", () => {
    const [target] = base.findings;
    const existing: KnownFinding[] = [
      { ...row(target!.fingerprint, "open", target!.file), title: target!.title, category: target!.category, kind: target!.kind },
    ];
    const moved = { ...target!, file: "src/extracted.ts", fingerprint: "abababababababab" };
    const result: ReviewResult = {
      ...base,
      status: "partial",
      findings: [moved],
      files: [...base.files, { path: "src/extracted.ts", changeType: "added", additions: 10, deletions: 0 }],
      coverage: { ...base.coverage, reviewedFiles: ["src/extracted.ts"] },
    };
    expect(findingTransitions(existing, result).resolved).toEqual([target!.fingerprint]);
  });

  it("does not pair pattern rule matches, or model findings under different rules, as a move", () => {
    const [target] = base.findings;
    const result = (finding: ReviewResult["findings"][number]): ReviewResult => ({
      ...base,
      status: "partial",
      findings: [finding],
      files: [...base.files, { path: "src/extracted.ts", changeType: "added", additions: 10, deletions: 0 }],
      coverage: { ...base.coverage, reviewedFiles: ["src/extracted.ts"] },
    });
    const known = (extra: Partial<KnownFinding>): KnownFinding[] => [
      { ...row(target!.fingerprint, "open", target!.file), title: target!.title, category: target!.category, kind: target!.kind, ...extra },
    ];
    const elsewhere = { ...target!, file: "src/extracted.ts", fingerprint: "abababababababab" };

    // Two matches of one pattern rule share its title.
    const pattern = { ...elsewhere, source: "rule" as const, ruleId: "no-b" };
    expect(findingTransitions(known({ ruleId: "no-b", model: null }), result(pattern)).resolved).toEqual([]);

    // Model findings with one title under different rules are different problems.
    const ruled = { ...elsewhere, source: "rule" as const, ruleId: "thin", model: "m" };
    expect(findingTransitions(known({ ruleId: "other", model: "m" }), result(ruled)).resolved).toEqual([]);
    expect(findingTransitions(known({ ruleId: "thin", model: "m" }), result(ruled)).resolved).toEqual([target!.fingerprint]);
  });
});

describe("findingLifecycle", () => {
  const known = (finding: ReviewResult["findings"][number], state = "open"): KnownFinding => ({
    fingerprint: finding.fingerprint,
    state,
    file: finding.file,
    title: finding.title,
    startLine: finding.startLine,
    severity: finding.severity,
    category: finding.category,
    kind: finding.kind,
  });
  // The same problem, in another file: what a move or rename looks like to the next run.
  const elsewhere = (finding: ReviewResult["findings"][number], file: string) => ({
    ...finding,
    file,
    fingerprint: `${finding.fingerprint.slice(0, 12)}0000`,
  });

  it("is undefined on a change's first review and for a failed run", () => {
    expect(findingLifecycle([], base)).toBeUndefined();
    expect(findingLifecycle([known(base.findings[0]!)], { ...base, status: "failed" })).toBeUndefined();
  });

  it("sorts reported findings into new, still open (ignored ones included) and reopened", () => {
    const [kept, reopened, ignored, fresh] = base.findings;
    const lifecycle = findingLifecycle([known(kept!), known(reopened!, "resolved"), known(ignored!, "ignored")], base)!;
    expect(lifecycle.new).toEqual([fresh!.fingerprint]);
    expect(lifecycle.stillOpen).toEqual([kept!.fingerprint, ignored!.fingerprint]);
    expect(lifecycle.reopened).toEqual([reopened!.fingerprint]);
    expect(lifecycle.gone).toEqual([]);
  });

  it("calls a finding fixed when its reviewed file no longer has it", () => {
    const [gone, ...rest] = base.findings;
    const lifecycle = findingLifecycle([known(gone!)], { ...base, findings: rest })!;
    expect(lifecycle.gone).toEqual([
      { fingerprint: gone!.fingerprint, title: gone!.title, file: gone!.file, startLine: gone!.startLine, severity: gone!.severity, outcome: "fixed" },
    ]);
  });

  it("keeps the end line of a gone finding when its row has one", () => {
    const [gone, ...rest] = base.findings;
    const lifecycle = findingLifecycle([{ ...known(gone!), endLine: gone!.startLine + 3 }], { ...base, findings: rest })!;
    expect(lifecycle.gone).toMatchObject([{ startLine: gone!.startLine, endLine: gone!.startLine + 3 }]);
  });

  it("calls a finding invalidated, not fixed, when its file left the change or was deleted", () => {
    const [target] = base.findings;
    const left = findingLifecycle([{ ...known(target!), fingerprint: "eeeeeeeeeeeeeeee", file: "gone/from/the/change.ts" }], base)!;
    expect(left.gone).toMatchObject([{ outcome: "invalidated", reason: "left_change" }]);

    const deletedFile = { path: target!.file, changeType: "deleted" as const, additions: 0, deletions: 10 };
    const deleted = findingLifecycle([known(target!)], {
      ...base,
      findings: [],
      files: [deletedFile],
      coverage: { ...base.coverage, reviewedFiles: [] },
    })!;
    expect(deleted.gone).toMatchObject([{ fingerprint: target!.fingerprint, outcome: "invalidated", reason: "deleted" }]);
  });

  it("calls a renamed file's finding invalidated, and the same finding at the new path still open", () => {
    const [target] = base.findings;
    const moved = elsewhere(target!, "src/main.ts");
    const lifecycle = findingLifecycle([known(target!)], {
      ...base,
      findings: [moved],
      files: [{ path: "src/main.ts", previousPath: target!.file, changeType: "renamed", additions: 0, deletions: 0 }],
      coverage: { ...base.coverage, reviewedFiles: ["src/main.ts"] },
    })!;
    expect(lifecycle.gone).toMatchObject([{ fingerprint: target!.fingerprint, outcome: "invalidated", reason: "renamed" }]);
    expect(lifecycle).toMatchObject({ new: [], stillOpen: [moved.fingerprint] });
  });

  const added = (...paths: string[]) => [
    ...base.files,
    ...paths.map((path) => ({ path, changeType: "added" as const, additions: 10, deletions: 0 })),
  ];

  it("calls a finding moved to a file the change adds invalidated, and it still open there", () => {
    const [target, other] = base.findings;
    const moved = elsewhere(target!, "src/other.ts");
    const lifecycle = findingLifecycle([known(target!), known(other!)], {
      ...base,
      findings: [other!, moved],
      files: added("src/other.ts"),
    })!;
    expect(lifecycle.gone).toMatchObject([{ fingerprint: target!.fingerprint, outcome: "invalidated", reason: "moved" }]);
    expect(lifecycle.stillOpen).toEqual([other!.fingerprint, moved.fingerprint]);
    expect(lifecycle.new).toEqual([]);
  });

  it("calls a finding fixed when the same problem shows up in a file that already existed", () => {
    const [target, other] = base.findings;
    const coincidence = elsewhere(target!, "src/existing.ts");
    const lifecycle = findingLifecycle([known(target!), known(other!)], {
      ...base,
      findings: [other!, coincidence],
      files: [...base.files, { path: "src/existing.ts", changeType: "modified", additions: 1, deletions: 0 }],
    })!;
    expect(lifecycle.gone).toMatchObject([{ fingerprint: target!.fingerprint, outcome: "fixed" }]);
    expect(lifecycle.new).toEqual([coincidence.fingerprint]);
  });

  it("matches no move when more than one new file has the same problem", () => {
    const [target, other] = base.findings;
    const first = elsewhere(target!, "src/one.ts");
    const second = { ...elsewhere(target!, "src/two.ts"), fingerprint: "9999999999999999" };
    const lifecycle = findingLifecycle([known(target!), known(other!)], {
      ...base,
      findings: [other!, first, second],
      files: added("src/one.ts", "src/two.ts"),
    })!;
    expect(lifecycle.gone).toMatchObject([{ fingerprint: target!.fingerprint, outcome: "fixed" }]);
    expect(lifecycle.new).toEqual([first.fingerprint, second.fingerprint]);
  });

  it("calls a finding moved out of a file a partial run skipped invalidated", () => {
    const [target] = base.findings;
    const moved = elsewhere(target!, "src/other.ts");
    const lifecycle = findingLifecycle([known(target!)], {
      ...base,
      status: "partial",
      findings: [moved],
      files: added("src/other.ts"),
      coverage: { ...base.coverage, reviewedFiles: ["src/other.ts"] },
    })!;
    expect(lifecycle.gone).toMatchObject([{ fingerprint: target!.fingerprint, outcome: "invalidated", reason: "moved" }]);
    expect(lifecycle).toMatchObject({ new: [], stillOpen: [moved.fingerprint] });
  });

  it("says nothing about a finding in a file a partial run skipped", () => {
    const [target, ...rest] = base.findings;
    const lifecycle = findingLifecycle([known(target!)], {
      ...base,
      status: "partial",
      findings: rest.filter((f) => f.file !== target!.file),
      coverage: { ...base.coverage, reviewedFiles: [] },
    })!;
    expect(lifecycle.gone).toEqual([]);
  });
});

describe("syncFindings lifecycle", () => {
  it("marks first-run findings new, then still open, fixed or invalidated on later runs", async () => {
    await sync(base);
    expect((await rows()).every((row) => row.lifecycle === "new")).toBe(true);

    const [fixed, moved, ...rest] = base.findings;
    const movedHere = { ...moved!, file: "src/other.ts", fingerprint: "abababababababab" };
    const files = [...base.files, { path: "src/other.ts", changeType: "added" as const, additions: 10, deletions: 0 }];
    await sync({ ...base, findings: [...rest, movedHere], files });
    expect(await byTitle(rest[0]!.title)).toMatchObject({ state: "open", lifecycle: "still_open" });
    expect((await rows()).find((row) => row.fingerprint === fixed!.fingerprint)).toMatchObject({ state: "resolved", lifecycle: "fixed" });
    expect((await rows()).find((row) => row.fingerprint === moved!.fingerprint)).toMatchObject({ state: "resolved", lifecycle: "invalidated" });
    expect((await rows()).find((row) => row.fingerprint === movedHere.fingerprint)).toMatchObject({ state: "open", lifecycle: "still_open" });
  });

  it("keeps a finding a partial run did not read still open", async () => {
    await sync(base);
    const file = base.findings[0]!.file;
    await sync({
      ...base,
      status: "partial",
      findings: [],
      coverage: { ...base.coverage, reviewedFiles: base.coverage.reviewedFiles.filter((f) => f !== file) },
    });
    expect((await rows()).every((row) => row.state === "open" && row.lifecycle === "still_open")).toBe(true);
  });

  it("marks a fixed finding that comes back reopened, then still open", async () => {
    await sync(base);
    const [back, ...rest] = base.findings;
    await sync({ ...base, findings: rest });
    await sync(base);
    expect(await byTitle(back!.title)).toMatchObject({ state: "open", lifecycle: "reopened" });
    await sync(base);
    expect(await byTitle(back!.title)).toMatchObject({ state: "open", lifecycle: "still_open" });
  });

  it("moves an ignored finding no run reports again off new", async () => {
    await sync(base);
    const [target, ...rest] = base.findings;
    await prisma.finding.updateMany({ where: { fingerprint: target!.fingerprint }, data: { state: "ignored" } });
    await sync({ ...base, findings: rest });
    expect(await byTitle(target!.title)).toMatchObject({ state: "ignored", lifecycle: "still_open" });
  });

  it("writes the lifecycle stored in the result, and leaves a finding ignored meanwhile alone", async () => {
    await sync(base);
    const [ignored, fixed, ...rest] = base.findings;
    // Worked out by the worker before the user ignored the first finding.
    const lifecycle = {
      new: [],
      stillOpen: rest.map((f) => f.fingerprint),
      reopened: [],
      gone: [ignored!, fixed!].map((f) => ({ ...f, outcome: "fixed" as const })),
    };
    await prisma.finding.updateMany({ where: { fingerprint: ignored!.fingerprint }, data: { state: "ignored" } });
    await sync({ ...base, findings: rest, lifecycle });
    expect(await byTitle(ignored!.title)).toMatchObject({ state: "ignored" });
    expect(await byTitle(fixed!.title)).toMatchObject({ state: "resolved", lifecycle: "fixed" });
  });

  it("stores the end line of each finding", async () => {
    await sync(base);
    const [finding] = base.findings;
    expect(await byTitle(finding!.title)).toMatchObject({ startLine: finding!.startLine, endLine: finding!.endLine });
  });
});

describe("threadOperations", () => {
  it("adds failed thread updates, toward the state the finding now has", () => {
    const existing = [
      { fingerprint: "aaaaaaaaaaaaaaaa", state: "resolved", file: "a.ts", threadPending: true },
      { fingerprint: "bbbbbbbbbbbbbbbb", state: "open", file: "a.ts", threadPending: true },
      { fingerprint: "cccccccccccccccc", state: "ignored", file: "a.ts", threadPending: true },
      { fingerprint: "dddddddddddddddd", state: "open", file: "a.ts", threadPending: false },
      // Pending a reopen, but this run resolves it again: the transition wins.
      { fingerprint: "eeeeeeeeeeeeeeee", state: "open", file: "a.ts", threadPending: true },
    ];
    expect(threadOperations(existing, { resolved: ["eeeeeeeeeeeeeeee"], reopened: [] })).toEqual({
      resolve: ["eeeeeeeeeeeeeeee", "aaaaaaaaaaaaaaaa"],
      reopen: ["bbbbbbbbbbbbbbbb"],
    });
  });
});

describe("syncFindings thread outcome", () => {
  it("marks failed thread updates pending and clears settled ones, even for a failed run", async () => {
    await sync(base);
    const [failed, settled] = base.findings.map((f) => f.fingerprint);
    const { id } = await job(repoId, 7, base);
    await syncFindings({ repositoryId: repoId, number: 7, jobId: id, result: base, threads: { attempted: [failed!, settled!], failed: [failed!] } });
    const pending = async (print: string) => (await prisma.finding.findFirstOrThrow({ where: { fingerprint: print } })).threadPending;
    expect(await pending(failed!)).toBe(true);
    expect(await pending(settled!)).toBe(false);

    await syncFindings({
      repositoryId: repoId,
      number: 7,
      jobId: id,
      result: { ...base, status: "failed" },
      threads: { attempted: [failed!], failed: [] },
    });
    expect(await pending(failed!)).toBe(false);
  });
});

describe("GET /api/findings", () => {
  it("lists the user's findings with their repository, filtered and paged", async () => {
    await sync(base);
    const critical = base.findings.filter((f) => f.severity === "critical").length;

    const res = await request(app).get("/api/findings?severity=critical").set("Cookie", cookie);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(critical);
    expect(res.body.findings[0]).toMatchObject({
      number: 7,
      state: "open",
      severity: "critical",
      author: "alice",
      repository: { fullPath: "team/web", provider: "gitlab" },
    });

    const paged = await request(app).get("/api/findings?limit=1&page=2").set("Cookie", cookie);
    expect(paged.body.findings).toHaveLength(1);
    expect(paged.body.total).toBe((await rows()).length);
  });

  it("searches by change number and title", async () => {
    await sync(base);
    await sync(base, { number: 8 });
    const byNumber = await request(app).get("/api/findings?q=!8").set("Cookie", cookie);
    expect(byNumber.body.findings.every((f: { number: number }) => f.number === 8)).toBe(true);
    const byText = await request(app).get(`/api/findings?q=${encodeURIComponent("SQL built")}`).set("Cookie", cookie);
    expect(byText.body.total).toBe(2);
  });

  it("never shows another user's findings", async () => {
    const other = await createUser("other@example.com");
    const otherRepo = await createRepo(other.workspace.id, "other/app");
    await sync(base, { repositoryId: otherRepo });
    const res = await request(app).get("/api/findings").set("Cookie", cookie);
    expect(res.body.total).toBe(0);
  });

  it("filters by lifecycle", async () => {
    await sync(base);
    const [fixed, ...rest] = base.findings;
    await sync({ ...base, findings: rest });
    const res = await request(app).get("/api/findings?lifecycle=fixed").set("Cookie", cookie);
    expect(res.status).toBe(200);
    expect(res.body.findings).toEqual([expect.objectContaining({ title: fixed!.title, state: "resolved", lifecycle: "fixed" })]);
    const open = await request(app).get("/api/findings?lifecycle=still_open").set("Cookie", cookie);
    expect(open.body.total).toBe(rest.length);
    const unknown = await request(app).get("/api/findings?lifecycle=gone").set("Cookie", cookie);
    expect(unknown.status).toBe(400);
  });

  it("rejects an unknown filter value", async () => {
    const res = await request(app).get("/api/findings?state=done").set("Cookie", cookie);
    expect(res.status).toBe(400);
  });

  it("filters by why a finding was ignored", async () => {
    await sync(base);
    const [falsePositive, intentional] = await rows();
    await prisma.finding.update({
      where: { id: falsePositive!.id },
      data: { state: "ignored", ignoredAt: new Date(), ignoreReason: "false_positive" },
    });
    await prisma.finding.update({
      where: { id: intentional!.id },
      data: { state: "ignored", ignoredAt: new Date(), ignoreReason: "intentional" },
    });

    const res = await request(app).get("/api/findings?state=ignored&ignoreReason=false_positive").set("Cookie", cookie);
    expect(res.status).toBe(200);
    expect(res.body.findings.map((f: { id: string }) => f.id)).toEqual([falsePositive!.id]);

    const unknown = await request(app).get("/api/findings?ignoreReason=wrong").set("Cookie", cookie);
    expect(unknown.status).toBe(400);
  });
});

describe("GET /api/findings sorting", () => {
  const list = async (query: string) =>
    (await request(app).get(`/api/findings?${query}`).set("Cookie", cookie)).body.findings as {
      number: number;
      severity: string;
      author: string | null;
      repository: { fullPath: string };
    }[];

  it("sorts severity by rank, most severe first when descending", async () => {
    await sync(base);
    const rank = ["critical", "major", "minor", "info"];
    const desc = (await list("sort=severity&dir=desc")).map((f) => rank.indexOf(f.severity));
    expect(desc).toEqual([...desc].sort((a, b) => a - b));
    expect(desc[0]).toBe(0);
    const asc = (await list("sort=severity&dir=asc")).map((f) => rank.indexOf(f.severity));
    expect(asc).toEqual([...asc].sort((a, b) => b - a));
  });

  it("sorts by change number and by repository", async () => {
    await sync(base, { number: 9 });
    await sync(base, { number: 3 });
    const numbers = (await list("sort=number&dir=asc")).map((f) => f.number);
    expect(numbers[0]).toBe(3);
    expect(numbers.at(-1)).toBe(9);

    const second = await createRepo(workspaceId, "team/api");
    await sync(base, { repositoryId: second });
    const paths = (await list("sort=repository&dir=asc&limit=100")).map((f) => f.repository.fullPath);
    expect(paths[0]).toBe("team/api");
    expect(paths.at(-1)).toBe("team/web");
  });

  it("puts findings without an author last either way", async () => {
    await sync(base, { number: 1, author: "zed" });
    await sync(base, { number: 2, author: "amy" });
    await prisma.finding.updateMany({ where: { number: 1 }, data: { author: null } });
    for (const dir of ["asc", "desc"]) {
      const authors = (await list(`sort=author&dir=${dir}&limit=100`)).map((f) => f.author);
      expect(authors.at(-1)).toBeNull();
      expect(authors[0]).toBe("amy");
    }
  });

  it("rejects an unknown sort", async () => {
    const res = await request(app).get("/api/findings?sort=fingerprint").set("Cookie", cookie);
    expect(res.status).toBe(400);
  });
});

describe("GET /api/findings/:id", () => {
  it("returns the row with the full finding and the change it was found on", async () => {
    await sync(base);
    const target = base.findings.find((f) => f.suggestion)!;
    const row = await prisma.finding.findFirstOrThrow({ where: { fingerprint: target.fingerprint } });
    const res = await request(app).get(`/api/findings/${row.id}`).set("Cookie", cookie);
    expect(res.status).toBe(200);
    expect(res.body.finding).toMatchObject({ id: row.id, title: target.title, author: "alice" });
    expect(res.body.finding.fingerprint).toBeUndefined();
    expect(res.body.detail).toMatchObject({ body: target.body, suggestion: target.suggestion, endLine: target.endLine });
    expect(res.body.change).toMatchObject({ title: base.change.title, number: base.change.number });
  });

  it("falls back to the row alone once its run is gone", async () => {
    await sync(base);
    const [row] = await rows();
    await prisma.reviewJob.deleteMany();
    const res = await request(app).get(`/api/findings/${row!.id}`).set("Cookie", cookie);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ finding: { id: row!.id, lastJobId: null }, detail: null, change: null });
  });

  it("404s on another user's finding", async () => {
    const other = await createUser("other@example.com");
    const otherRepo = await createRepo(other.workspace.id, "other/app");
    await sync(base, { repositoryId: otherRepo });
    const theirs = await prisma.finding.findFirstOrThrow({ where: { repositoryId: otherRepo } });
    const res = await request(app).get(`/api/findings/${theirs.id}`).set("Cookie", cookie);
    expect(res.status).toBe(404);
  });
});

describe("GET /api/findings/stats", () => {
  it("counts open findings by severity and the resolution rate", async () => {
    await sync(base);
    await sync({ ...base, findings: base.findings.slice(1) });
    const total = (await rows()).length;
    const res = await request(app).get("/api/findings/stats").set("Cookie", cookie);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ days: 30, open: total - 1, resolved: 1, total });
    expect(res.body.resolutionRate).toBe(Math.round((1 / total) * 100));
    const bySeverity = Object.values(res.body.openBySeverity as Record<string, number>).reduce((a, b) => a + b, 0);
    expect(bySeverity).toBe(total - 1);
    expect(res.body).toMatchObject({ staleOpen: 0, falsePositives: 0, found: total, falsePositiveRate: 0 });
  });

  it("counts stale open findings, the median time to resolve and false positives", async () => {
    await sync(base);
    const [stale, fast, slow, dismissed] = await rows();
    expect(dismissed).toBeDefined();
    const hours = (n: number) => n * 3_600_000;
    const now = Date.now();
    await prisma.finding.update({ where: { id: stale!.id }, data: { firstSeenAt: new Date(now - hours(40 * 24)) } });
    for (const [row, took] of [
      [fast!, hours(2)],
      [slow!, hours(6)],
    ] as const) {
      await prisma.finding.update({
        where: { id: row.id },
        data: { state: "resolved", firstSeenAt: new Date(now - hours(10)), resolvedAt: new Date(now - hours(10) + took) },
      });
    }
    await request(app)
      .patch(`/api/findings/${dismissed!.id}`)
      .set("Cookie", cookie)
      .send({ state: "ignored", reason: "false_positive" });

    const total = (await rows()).length;
    const res = await request(app).get("/api/findings/stats").set("Cookie", cookie);
    // The stale finding was first seen before the period, so it is not "found" in it.
    expect(res.body).toMatchObject({
      staleOpen: 1,
      medianTimeToResolve: hours(4),
      falsePositives: 1,
      found: total - 1,
      falsePositiveRate: Math.round((1 / (total - 1)) * 100),
    });
  });

  describe("false-positive breakdown", () => {
    const fp = { state: "ignored", ignoreReason: "false_positive" } as const;

    // Rows in the period with known categories and severities, plus one seen
    // before it. Two changes, since one sample result has too few findings.
    async function seed() {
      await sync(base);
      await sync(base, { number: 8 });
      const [a, b, c, d, old] = await rows();
      expect(old).toBeDefined();
      await prisma.finding.updateMany({ where: { repositoryId: repoId }, data: { category: "bug", severity: "major" } });
      await prisma.finding.update({ where: { id: a!.id }, data: { category: "style", severity: "minor", ...fp } });
      await prisma.finding.update({ where: { id: b!.id }, data: { category: "style", severity: "minor" } });
      await prisma.finding.update({ where: { id: c!.id }, data: fp });
      // Ignored for another reason: found, but not a false positive.
      await prisma.finding.update({ where: { id: d!.id }, data: { state: "ignored", ignoreReason: "intentional" } });
      await prisma.finding.update({ where: { id: old!.id }, data: { ...fp, firstSeenAt: new Date(Date.now() - 40 * 86_400_000) } });
      return { found: (await rows()).length - 1 };
    }

    it("groups found and false-positive counts by category and severity", async () => {
      const { found } = await seed();
      const res = await request(app).get("/api/findings/stats").set("Cookie", cookie);
      const bugs = found - 2;
      expect(res.body.falsePositivesBy.category).toEqual([
        { key: "style", found: 2, falsePositives: 1, rate: 50 },
        { key: "bug", found: bugs, falsePositives: 1, rate: Math.round((1 / bugs) * 100) },
      ]);
      expect(res.body.falsePositivesBy.severity).toEqual([
        { key: "major", found: bugs, falsePositives: 1, rate: Math.round((1 / bugs) * 100) },
        { key: "minor", found: 2, falsePositives: 1, rate: 50 },
      ]);
    });

    it("groups by the model that raised each finding, whatever happened to its run", async () => {
      const { found } = await seed();
      const model = base.findings[0]!.model;
      // A false positive from a tool, or a row nothing could be backfilled for.
      // Rows share titles across the two changes, so pick by state, not order.
      const analyzer = (await rows()).find((row) => row.ignoreReason === "false_positive" && row.category === "style");
      await prisma.finding.update({ where: { id: analyzer!.id }, data: { model: null } });
      await prisma.reviewJob.deleteMany();
      const res = await request(app).get("/api/findings/stats").set("Cookie", cookie);
      expect(res.body.falsePositivesBy.model).toEqual([
        { key: null, found: 1, falsePositives: 1, rate: 100 },
        { key: model, found: found - 1, falsePositives: 1, rate: Math.round((1 / (found - 1)) * 100) },
      ]);
    });

    it("counts findings per rule, leaving out findings without one", async () => {
      await seed();
      const [a, b, c] = (await rows()).filter((row) => row.firstSeenAt.getTime() > Date.now() - 86_400_000);
      await prisma.finding.update({ where: { id: a!.id }, data: { ruleId: "no-db", ...fp } });
      await prisma.finding.update({ where: { id: b!.id }, data: { ruleId: "no-db", state: "open", ignoreReason: null } });
      await prisma.finding.update({ where: { id: c!.id }, data: { ruleId: "naming", state: "open", ignoreReason: null } });
      const res = await request(app).get("/api/findings/stats").set("Cookie", cookie);
      expect(res.body.falsePositivesBy.rule).toEqual([
        { key: "no-db", found: 2, falsePositives: 1, rate: 50 },
        { key: "naming", found: 1, falsePositives: 0, rate: 0 },
      ]);
    });

    it("groups categories it does not know under other, so the rows add up to found", async () => {
      const { found } = await seed();
      const legacy = (await rows()).find((row) => row.state === "open" && row.category === "style");
      await prisma.finding.update({ where: { id: legacy!.id }, data: { category: "naming" } });
      const res = await request(app).get("/api/findings/stats").set("Cookie", cookie);
      const categories = res.body.falsePositivesBy.category as { key: string; found: number }[];
      expect(categories).toContainEqual({ key: "other", found: 1, falsePositives: 0, rate: 0 });
      expect(categories.reduce((sum, row) => sum + row.found, 0)).toBe(found);
      expect(res.body.falsePositives).toBe(2);
    });

    it("counts only the workspace's findings, narrowed by repository", async () => {
      const { found } = await seed();
      const other = await createUser("other@example.com");
      const otherRepo = await createRepo(other.workspace.id, "other/app");
      await sync(base, { repositoryId: otherRepo });
      await prisma.finding.updateMany({ where: { repositoryId: otherRepo }, data: { category: "docs", ...fp } });
      const secondRepo = await createRepo(workspaceId, "team/api");
      await sync(base, { repositoryId: secondRepo });
      await prisma.finding.updateMany({ where: { repositoryId: secondRepo }, data: { category: "security" } });

      const all = await request(app).get("/api/findings/stats").set("Cookie", cookie);
      const categories = (all.body.falsePositivesBy.category as { key: string }[]).map((row) => row.key);
      expect(categories).not.toContain("docs");
      expect(categories).toContain("security");
      const models = all.body.falsePositivesBy.model as { found: number }[];
      expect(models.reduce((sum, row) => sum + row.found, 0)).toBe(all.body.found);

      const narrowed = await request(app).get(`/api/findings/stats?repoId=${repoId}`).set("Cookie", cookie);
      expect((narrowed.body.falsePositivesBy.category as { key: string }[]).map((row) => row.key)).toEqual(["style", "bug"]);
      expect(narrowed.body.falsePositivesBy.model).toEqual([expect.objectContaining({ found, falsePositives: 2 })]);
    });
  });

  it("does not count invalidated findings as resolved", async () => {
    await sync(base);
    const [fixed, invalidated] = await rows();
    const resolvedAt = new Date();
    await prisma.finding.update({ where: { id: fixed!.id }, data: { state: "resolved", lifecycle: "fixed", resolvedAt } });
    await prisma.finding.update({ where: { id: invalidated!.id }, data: { state: "resolved", lifecycle: "invalidated", resolvedAt } });
    const total = (await rows()).length - 1;
    const res = await request(app).get("/api/findings/stats").set("Cookie", cookie);
    expect(res.body).toMatchObject({ resolved: 1, total, resolutionRate: Math.round((1 / total) * 100) });
  });

  it("leaves ignored findings out of the rate", async () => {
    await sync(base);
    await prisma.finding.updateMany({ data: { state: "ignored" } });
    const res = await request(app).get("/api/findings/stats").set("Cookie", cookie);
    expect(res.body).toMatchObject({ open: 0, total: 0, resolutionRate: null });
  });
});

describe("GET /api/findings/calibration", () => {
  type Seed = {
    confidence: number | null;
    state?: "open" | "resolved" | "ignored";
    ignoreReason?: "false_positive" | "intentional";
    lifecycle?: "new" | "invalidated";
    model?: string;
    category?: string;
    repositoryId?: string;
    firstSeenAt?: Date;
  };
  let seq = 0;
  const finding = (seed: Seed) =>
    prisma.finding.create({
      data: {
        repositoryId: seed.repositoryId ?? repoId,
        number: 7,
        fingerprint: `fp-${++seq}`,
        title: `Finding ${seq}`,
        file: "src/app.ts",
        startLine: 1,
        severity: "major",
        category: seed.category ?? "bug",
        kind: "potential_issue",
        changeTitle: "Change",
        model: seed.model ?? "anthropic/claude",
        confidence: seed.confidence,
        state: seed.state ?? "open",
        lifecycle: seed.lifecycle ?? "new",
        ...(seed.ignoreReason ? { ignoreReason: seed.ignoreReason } : {}),
        ...(seed.firstSeenAt ? { firstSeenAt: seed.firstSeenAt } : {}),
      },
    });
  const get = (query = "") => request(app).get(`/api/findings/calibration${query}`).set("Cookie", cookie);

  it("buckets findings by reported confidence, with rates over the decided ones", async () => {
    // 0.9 bucket: two fixed, one false positive, one open, one dismissed as intentional.
    await finding({ confidence: 0.92, state: "resolved" });
    await finding({ confidence: 0.95, state: "resolved" });
    await finding({ confidence: 0.9, state: "ignored", ignoreReason: "false_positive" });
    await finding({ confidence: 0.99, state: "open" });
    await finding({ confidence: 0.91, state: "ignored", ignoreReason: "intentional" });
    // 1.0 lands in the top bucket; an invalidated finding was not confirmed.
    await finding({ confidence: 1, state: "resolved", lifecycle: "invalidated" });
    await finding({ confidence: 0.55, state: "ignored", ignoreReason: "false_positive" });
    // Tool findings and rows nothing could be backfilled for have no confidence.
    await finding({ confidence: null, state: "resolved" });

    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ days: 30, groupBy: "none", selfReported: true });
    expect(res.body.note).toMatch(/own estimate/);
    expect(res.body.groups).toEqual([
      {
        key: null,
        found: 7,
        buckets: [
          { min: 0.5, max: 0.6, found: 1, confirmed: 0, falsePositives: 1, decided: 1, confirmedRate: 0, falsePositiveRate: 100 },
          { min: 0.9, max: 1, found: 6, confirmed: 2, falsePositives: 1, decided: 3, confirmedRate: 67, falsePositiveRate: 33 },
        ],
      },
    ]);
  });

  it("leaves the rates null for a bucket nothing has decided yet", async () => {
    await finding({ confidence: 0.7 });
    const res = await get();
    expect(res.body.groups[0].buckets).toEqual([
      { min: 0.7, max: 0.8, found: 1, confirmed: 0, falsePositives: 0, decided: 0, confirmedRate: null, falsePositiveRate: null },
    ]);
  });

  it("groups by model and by category, folding unknown categories into other", async () => {
    await finding({ confidence: 0.8, model: "openai/gpt-x", state: "resolved" });
    await finding({ confidence: 0.8, model: "anthropic/claude", category: "security" });
    await finding({ confidence: 0.8, model: "anthropic/claude", category: "naming" });

    const byModel = await get("?groupBy=model");
    expect(byModel.body.groups.map((g: { key: string; found: number }) => [g.key, g.found])).toEqual([
      ["anthropic/claude", 2],
      ["openai/gpt-x", 1],
    ]);
    const byCategory = await get("?groupBy=category");
    expect(byCategory.body.groups.map((g: { key: string }) => g.key).sort()).toEqual(["bug", "other", "security"]);
    expect((await get("?groupBy=severity")).status).toBe(400);
  });

  it("counts only the workspace's findings in the period, narrowed by repository", async () => {
    const other = await createUser("other@example.com");
    const theirs = await createRepo(other.workspace.id, "other/app");
    const second = await createRepo(workspaceId, "team/api");
    await finding({ confidence: 0.8 });
    await finding({ confidence: 0.8, repositoryId: second });
    await finding({ confidence: 0.8, repositoryId: theirs });
    await finding({ confidence: 0.8, firstSeenAt: new Date(Date.now() - 40 * 86_400_000) });

    expect((await get()).body.groups[0].found).toBe(2);
    expect((await get(`?repoId=${second}`)).body.groups[0].found).toBe(1);
    expect((await get("?days=60")).body.groups[0].found).toBe(3);
  });

  it("returns no groups when nothing has a reported confidence", async () => {
    await finding({ confidence: null });
    expect((await get()).body.groups).toEqual([]);
  });
});

describe("PATCH /api/findings/:id", () => {
  it("ignores and reopens a finding", async () => {
    await sync(base);
    const [row] = await rows();
    const ignored = await request(app).patch(`/api/findings/${row!.id}`).set("Cookie", cookie).send({ state: "ignored" });
    expect(ignored.status).toBe(200);
    expect(ignored.body.finding.state).toBe("ignored");
    expect(ignored.body.finding.ignoredAt).not.toBeNull();

    const reopened = await request(app).patch(`/api/findings/${row!.id}`).set("Cookie", cookie).send({ state: "open" });
    expect(reopened.body.finding).toMatchObject({ state: "open", ignoredAt: null });
  });

  it("no longer calls a fixed finding fixed once it is ignored or reopened", async () => {
    await sync(base);
    const [gone, ...rest] = base.findings;
    await sync({ ...base, findings: rest });
    const row = await byTitle(gone!.title);
    expect(row).toMatchObject({ state: "resolved", lifecycle: "fixed" });

    const ignored = await request(app).patch(`/api/findings/${row.id}`).set("Cookie", cookie).send({ state: "ignored" });
    expect(ignored.body.finding).toMatchObject({ state: "ignored", lifecycle: "still_open" });
    const reopened = await request(app).patch(`/api/findings/${row.id}`).set("Cookie", cookie).send({ state: "open" });
    expect(reopened.body.finding).toMatchObject({ state: "open", lifecycle: "still_open" });
  });

  it("stores why a finding was ignored and forgets it on reopen", async () => {
    await sync(base);
    const [row] = await rows();
    const url = `/api/findings/${row!.id}`;
    const ignored = await request(app)
      .patch(url)
      .set("Cookie", cookie)
      .send({ state: "ignored", reason: "false_positive", note: "  The input is validated upstream.  " });
    expect(ignored.body.finding).toMatchObject({
      ignoreReason: "false_positive",
      ignoreNote: "The input is validated upstream.",
    });
    const detail = await request(app).get(url).set("Cookie", cookie);
    expect(detail.body.finding).toMatchObject({ state: "ignored", ignoreReason: "false_positive" });

    const reopened = await request(app).patch(url).set("Cookie", cookie).send({ state: "open" });
    expect(reopened.body.finding).toMatchObject({ state: "open", ignoredAt: null, ignoreReason: null, ignoreNote: null });
  });

  it("records an unspecified reason and no note when none are given", async () => {
    await sync(base);
    const [row] = await rows();
    const res = await request(app)
      .patch(`/api/findings/${row!.id}`)
      .set("Cookie", cookie)
      .send({ state: "ignored", note: "   " });
    expect(res.body.finding).toMatchObject({ ignoreReason: "not_specified", ignoreNote: null });
  });

  it("rejects an unknown reason and an overlong note", async () => {
    await sync(base);
    const [row] = await rows();
    const url = `/api/findings/${row!.id}`;
    const badReason = await request(app).patch(url).set("Cookie", cookie).send({ state: "ignored", reason: "lazy" });
    expect(badReason.status).toBe(400);
    const longNote = await request(app)
      .patch(url)
      .set("Cookie", cookie)
      .send({ state: "ignored", reason: "intentional", note: "x".repeat(1001) });
    expect(longNote.status).toBe(400);
    expect(longNote.body.errors.note).toBeDefined();
  });

  it("refuses to mark a finding resolved by hand", async () => {
    await sync(base);
    const [row] = await rows();
    const res = await request(app).patch(`/api/findings/${row!.id}`).set("Cookie", cookie).send({ state: "resolved" });
    expect(res.status).toBe(400);
  });

  it("404s on another user's finding", async () => {
    const other = await createUser("other@example.com");
    const otherRepo = await createRepo(other.workspace.id, "other/app");
    await sync(base, { repositoryId: otherRepo });
    const theirs = await prisma.finding.findFirstOrThrow({ where: { repositoryId: otherRepo } });
    const res = await request(app).patch(`/api/findings/${theirs.id}`).set("Cookie", cookie).send({ state: "ignored" });
    expect(res.status).toBe(404);
  });
});
