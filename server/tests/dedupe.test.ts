import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/review/config/resolve.ts";
import type { Finding } from "../src/review/core/models.ts";
import { duplicatesUserPrompt } from "../src/review/llm/prompt.ts";
import { DEDUPE_MAX_GROUP, candidateGroups, dedupeAcrossLenses } from "../src/review/validate/dedupeAcrossLenses.ts";
import { mergeAcrossLenses } from "../src/review/validate/lensDedupe.ts";
import { fakeModel } from "./helpers/model.ts";

const config = resolveConfig({}).config;

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    file: "src/worker/run.ts",
    startLine: 137,
    endLine: 142,
    severity: "minor",
    category: "logic",
    kind: "potential_issue",
    effort: "moderate",
    title: "A running draft can overwrite a privacy decision.",
    body: "`decide` checks the claim but not whether the request already has an outcome.",
    confidence: 0.9,
    evidence: "execution_path",
    evidenceNote: "n",
    evidenceFiles: [],
    source: "llm",
    fingerprint: "g",
    bucket: "actionable",
    ...overrides,
  };
}

// The shape of review 4634aef5: one bug reported by the general pass and three
// specialists, worded too differently for titles to match.
const general = finding();
const naming = finding({ reviewer: "naming", title: "A model decline can overwrite the outcome set when suggestions are disabled", fingerprint: "n" });
const invariants = finding({ reviewer: "invariants", title: "The worker can overwrite a privacy outcome already saved by settings", fingerprint: "i", severity: "major" });
const callSite = finding({
  reviewer: "consistency",
  startLine: 309,
  endLine: 314,
  title: "A model decline can overwrite a cancellation saved by the settings endpoint",
  body: "If the settings endpoint commits first, `decide` replaces the stored outcome.",
  fingerprint: "c",
});

function run(findings: Finding[], respond: unknown) {
  const lensed = mergeAcrossLenses(findings);
  const model = fakeModel({ finding_duplicates: respond });
  const result = dedupeAcrossLenses({
    findings: lensed.findings,
    contributors: lensed.contributors,
    generate: model.generate,
    config,
    concurrency: 2,
  });
  return { result, requests: model.requests, lensed };
}

describe("candidateGroups", () => {
  const own = (f: Finding) => new Set([f.reviewer]);

  it("links nearby reports from different passes, and far ones that name the same identifier", () => {
    const groups = candidateGroups([general, naming, invariants, callSite], own);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.map((f) => f.fingerprint).sort()).toEqual(["c", "g", "i", "n"]);
  });

  it("never groups reports from one pass, other files, or far-apart lines naming nothing in common", () => {
    expect(candidateGroups([general, finding({ fingerprint: "g2", title: "Another" })], own)).toEqual([]);
    expect(candidateGroups([general, finding({ reviewer: "naming", file: "src/other.ts", fingerprint: "o" })], own)).toEqual([]);
    expect(
      candidateGroups([general, finding({ reviewer: "naming", startLine: 300, endLine: 300, body: "plain", fingerprint: "f" })], own),
    ).toEqual([]);
  });

  it("does not link far-apart reports on a common word in backticks", () => {
    const far = (body: string) => finding({ reviewer: "naming", startLine: 300, endLine: 300, body, fingerprint: "f" });
    expect(candidateGroups([finding({ body: "Returns `null` here." }), far("Can be `null` too.")], own)).toEqual([]);
    expect(candidateGroups([finding({ body: "`decide` returns early." }), far("Calls `decide` late.")], own)).toHaveLength(1);
  });
});

describe("duplicatesUserPrompt", () => {
  it("shows every finding of a full group, however long each one is", () => {
    const long = "x".repeat(3000);
    const findings = Array.from({ length: DEDUPE_MAX_GROUP }, (_, i) => finding({ title: `Finding number ${i}`, body: long, evidenceNote: long }));
    const prompt = duplicatesUserPrompt(findings);
    for (let i = 0; i < DEDUPE_MAX_GROUP; i += 1) expect(prompt).toContain(`Title: Finding number ${i}`);
    // Only the per-finding caps cut: the cap on the whole list never does.
    expect(prompt).not.toContain("\n[truncated]");
  });
});

describe("dedupeAcrossLenses", () => {
  it("makes no model call when one pass reported everything", async () => {
    const { result, requests } = run([general, finding({ startLine: 140, endLine: 140, title: "Other", fingerprint: "g2" })], { groups: [] });
    expect(requests).toHaveLength(0);
    expect((await result).merged).toBe(0);
  });

  it("merges what the model groups, keeping the stronger report and every pass behind it", async () => {
    const { result, requests } = run([general, naming, invariants, callSite], { groups: [[0, 1, 2, 3]] });
    const deduped = await result;
    expect(requests).toHaveLength(1);
    expect(requests[0]!.prompt).toContain("A running draft can overwrite a privacy decision.");
    expect(deduped.merged).toBe(3);
    expect(deduped.findings.map((f) => f.fingerprint)).toEqual(["i"]);
    // The general pass reported it too, so no lens's own limit may drop it.
    expect([...deduped.shared]).toEqual(["i"]);
    expect(deduped.usage.map((u) => u.purpose)).toEqual(["verify"]);
  });

  it("keeps apart what the model does not group", async () => {
    const other = finding({ reviewer: "naming", title: "Retention can delete the link needed to scrub an excerpt", fingerprint: "r" });
    const deduped = await run([general, other], { groups: [] }).result;
    expect(deduped.findings.map((f) => f.fingerprint).sort()).toEqual(["g", "r"]);
    expect(deduped.merged).toBe(0);
  });

  it("refuses to merge two reports from one pass, and ignores bad or repeated indices", async () => {
    const second = finding({ reviewer: "naming", startLine: 139, endLine: 139, title: "Outcome is lost", fingerprint: "n2" });
    // Sorted by compareFindings: the minor findings tie, so file order and line
    // decide; indices are into that order.
    const { result } = run([general, naming, second], { groups: [[0, 1, 2, 2, 9, -1]] });
    const deduped = await result;
    expect(deduped.merged).toBe(1);
    expect(deduped.findings).toHaveLength(2);
    expect(deduped.findings.some((f) => f.reviewer === "naming")).toBe(true);
  });

  it("keeps the general report on a tie, whatever order the model names them in", async () => {
    // Equal severity and confidence: the earlier line sorts first, so the
    // specialist's report is index 0 and the model names it first.
    const specialist = finding({ reviewer: "naming", startLine: 130, endLine: 130, title: "Outcome is lost", fingerprint: "n" });
    const { result, requests } = run([general, specialist], { groups: [[0, 1]] });
    const deduped = await result;
    expect(requests[0]!.prompt).toMatch(/\[0\][^\n]*\nTitle: Outcome is lost/);
    expect(deduped.findings.map((f) => f.fingerprint)).toEqual(["g"]);
    expect(deduped.findings[0]!.reviewer).toBeUndefined();
    expect(deduped.shared.size).toBe(0);
  });

  it("keeps every finding and warns when the call fails", async () => {
    const deduped = await run([general, naming], new Error("model down")).result;
    expect(deduped.findings).toHaveLength(2);
    expect(deduped.merged).toBe(0);
    expect(deduped.warnings).toEqual(["Duplicate check failed for 1 group, kept as reported: model down"]);
  });
});
