import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/review/config/resolve.ts";
import type { Finding } from "../src/review/core/models.ts";
import { duplicatesUserPrompt } from "../src/review/llm/prompt.ts";
import { repairDuplicatesOutput } from "../src/review/llm/schemas.ts";
import { DEDUPE_MAX_GROUP, candidateGroups, dedupeAcrossLenses } from "../src/review/validate/dedupeAcrossLenses.ts";
import { collapseFingerprints, mergeAcrossLenses } from "../src/review/validate/lensDedupe.ts";
import { fingerprint } from "../src/review/core/fingerprint.ts";
import { demoteFinding, mergeDuplicate } from "../src/review/validate/validator.ts";
import { makeChangeSet } from "./helpers/changeSet.ts";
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

function run(findings: Finding[], respond: unknown, maxFindings = config.review.maxFindings, settings = config) {
  const lensed = mergeAcrossLenses(findings, config);
  const model = fakeModel({ finding_duplicates: respond });
  const result = dedupeAcrossLenses({
    findings: lensed.findings,
    contributors: lensed.contributors,
    generate: model.generate,
    config: settings,
    concurrency: 2,
    maxFindings,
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

  it("does not link reports on the file they are in", () => {
    const far = (body: string) => finding({ reviewer: "naming", startLine: 300, endLine: 300, body, fingerprint: "f" });
    expect(candidateGroups([finding({ body: "In `src/worker/run.ts` the claim is checked." }), far("`run.ts` retries forever.")], own)).toEqual([]);
  });

  it("never groups a missing-test report with a defect report", () => {
    const gap = finding({ reviewer: "tests", category: "testing", title: "Nothing tests the overwrite", fingerprint: "t" });
    expect(candidateGroups([general, gap], own)).toEqual([]);
  });

  it("never groups a maintainability report with a defect report", () => {
    const refactor = finding({ reviewer: "maintainability", category: "maintainability", title: "The draft overwrite check is duplicated", fingerprint: "m" });
    expect(candidateGroups([general, refactor], own)).toEqual([]);
  });

  it("splits a group too big for one call by nearness, so weak repeats are still compared", () => {
    // Twelve far-apart findings that all name `shared()`: one group by name,
    // too big for a call. The two weakest sit next to each other.
    const spread = Array.from({ length: 10 }, (_, i) =>
      finding({ reviewer: `p${i}`, startLine: 100 * (i + 1), endLine: 100 * (i + 1), severity: "major", body: "Calls `shared()`.", fingerprint: `s${i}` }),
    );
    const weakA = finding({ reviewer: "wa", startLine: 5000, endLine: 5000, severity: "info", body: "Calls `shared()`.", fingerprint: "wa" });
    const weakB = finding({ reviewer: "wb", startLine: 5003, endLine: 5003, severity: "info", body: "Calls `shared()`.", fingerprint: "wb" });
    const groups = candidateGroups([...spread, weakA, weakB], own);
    expect(groups.every((group) => group.length <= DEDUPE_MAX_GROUP)).toBe(true);
    expect(groups.map((group) => group.map((f) => f.fingerprint).sort())).toContainEqual(["wa", "wb"]);
  });
});

describe("repairDuplicatesOutput", () => {
  it("reads only whole numbers and digit strings as indices", () => {
    expect(repairDuplicatesOutput({ groups: [[null, 2], ["", 3], [true, 1], [false, 0], ["1", 2], [1.5, 4], "x"] })).toEqual({
      groups: [[2], [3], [1], [0], [1, 2], [4]],
    });
    expect(repairDuplicatesOutput({ groups: "none" })).toEqual({ groups: [] });
  });
});

describe("mergeDuplicate", () => {
  it("keeps the rule a weaker twin was reported under", () => {
    const rule = finding({ source: "rule", ruleId: "no-overwrite", confidence: 0.85, fingerprint: "g" });
    const specialist = finding({ reviewer: "naming", title: "Outcome is lost", confidence: 0.95, fingerprint: "n" });
    for (const merged of [mergeDuplicate(rule, specialist, config), mergeDuplicate(specialist, rule, config)]) {
      expect(merged).toMatchObject({ fingerprint: "n", reviewer: "naming", source: "rule", ruleId: "no-overwrite" });
    }
    expect(mergeDuplicate(specialist, finding({ confidence: 0.5 }), config)).toMatchObject({ source: "llm" });
    expect(mergeDuplicate(specialist, finding({ confidence: 0.5 }), config).ruleId).toBeUndefined();
  });

  it("keeps the rule with the lower floor when both reports name one", () => {
    const rule = (id: string) => ({ id, description: `Rule ${id}.`, severity: "major" as const });
    // The dashboard rule is held to the dashboard's floor (info), the file's to
    // the file's (major): losing the dashboard rule would let verify drop a
    // demoted report of it.
    const guarded = resolveConfig({
      global: { review: { severityFloor: "info" }, rules: [rule("dashboard")] },
      repoFile: { review: { severityFloor: "major" }, rules: [rule("file")] },
    }).config;
    const dashboard = finding({ source: "rule", ruleId: "dashboard", confidence: 0.6 });
    const file = finding({ source: "rule", ruleId: "file", confidence: 0.95 });
    for (const merged of [mergeDuplicate(dashboard, file, guarded), mergeDuplicate(file, dashboard, guarded)]) {
      expect(merged).toMatchObject({ confidence: 0.95, source: "rule", ruleId: "dashboard" });
    }
    // Equal floors: the stronger report keeps its own rule.
    expect(mergeDuplicate(dashboard, file, config).ruleId).toBe("file");
  });

  it("keeps the fingerprints both reports had folded in", () => {
    const kept = finding({ confidence: 0.95, mergedFingerprints: ["a"] });
    const twin = finding({ confidence: 0.5, mergedFingerprints: ["b", "g"] });
    for (const merged of [mergeDuplicate(kept, twin, config), mergeDuplicate(twin, kept, config)]) {
      expect(merged).toMatchObject({ confidence: 0.95, mergedFingerprints: ["a", "b"] });
    }
    expect(mergeDuplicate(finding(), finding({ confidence: 0.5 }), config).mergedFingerprints).toBeUndefined();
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
    // The invariants report is the stronger one, but the merged finding keeps
    // the general pass's fingerprint, so a rerun that merges differently
    // still reports it under the same one.
    expect(deduped.findings.map((f) => [f.fingerprint, f.reviewer])).toEqual([["g", "invariants"]]);
    // It stands for every pass behind it, for the per-reviewer limits.
    expect([...deduped.contributors.get("g")!].sort()).toEqual(["consistency", "invariants", "naming", undefined].sort());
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
    expect([...deduped.contributors.get("g")!]).toEqual([undefined, "naming"]);
  });

  it("keeps a rule violation's rule when a stronger specialist report is kept", async () => {
    const rule = finding({ source: "rule", ruleId: "no-overwrite", confidence: 0.85 });
    const strong = finding({ reviewer: "naming", title: "Outcome is lost", body: "plain", confidence: 0.95, fingerprint: "n" });
    const deduped = await run([rule, strong], { groups: [[0, 1]] }).result;
    expect(deduped.findings).toHaveLength(1);
    expect(deduped.findings[0]).toMatchObject({ reviewer: "naming", fingerprint: "g", source: "rule", ruleId: "no-overwrite" });
  });

  it("never shows the model a missing-test report beside a defect, so it cannot merge them", async () => {
    const gap = finding({ reviewer: "tests", category: "testing", startLine: 300, endLine: 300, title: "Nothing tests `decide`", fingerprint: "t" });
    const other = finding({ reviewer: "naming", startLine: 140, endLine: 140, title: "Outcome is lost", body: "plain", fingerprint: "n" });
    const { result, requests } = run([general, other, gap], { groups: [[0, 1, 2]] });
    const deduped = await result;
    expect(requests).toHaveLength(1);
    expect(requests[0]!.prompt).not.toContain("Nothing tests");
    expect(deduped.findings.map((f) => f.fingerprint).sort()).toEqual(["g", "t"]);
  });

  it("makes no call for a group ranked too far below max_findings to reach it", async () => {
    // Three stronger findings from one pass, then a nearby pair from two.
    const top = Array.from({ length: 4 }, (_, i) =>
      finding({ severity: "critical", startLine: 1000 * (i + 1), endLine: 1000 * (i + 1), title: `Top ${i}`, body: "plain", fingerprint: `t${i}` }),
    );
    const pair = [general, naming];
    const capped = run([...top, ...pair], { groups: [[0, 1]] }, 2);
    expect((await capped.result).merged).toBe(0);
    expect(capped.requests).toHaveLength(0);
    const roomy = run([...top, ...pair], { groups: [[0, 1]] }, 3);
    expect((await roomy.result).merged).toBe(1);
    expect(roomy.requests).toHaveLength(1);
  });

  it("asks the verify model when verification runs, and the review model when it is off", async () => {
    const verifyModel = "anthropic/claude-opus-5-5";
    const on = resolveConfig({ global: { llm: { verifyModel } } }).config;
    const off = resolveConfig({ global: { llm: { verifyModel }, review: { verify: "off" } } }).config;
    const verifying = run([general, naming], { groups: [] }, on.review.maxFindings, on);
    await verifying.result;
    expect(verifying.requests[0]!.model).toBe(verifyModel);
    const notVerifying = run([general, naming], { groups: [] }, off.review.maxFindings, off);
    const deduped = await notVerifying.result;
    expect(notVerifying.requests[0]!.model).toBe(off.llm.model);
    // Filed with the verifier either way.
    expect(deduped.usage.map((u) => u.purpose)).toEqual(["verify"]);
  });

  it("leaves a target free for the next group when nothing merged into it", async () => {
    // Indices in compareFindings order: two general-pass reports, then a
    // specialist's repeat of the first.
    const sibling = finding({ startLine: 139, endLine: 139, title: "Outcome is lost", body: "plain", fingerprint: "g2" });
    const repeat = finding({ reviewer: "naming", startLine: 141, endLine: 141, title: "Retention drops the scrub link", body: "plain", fingerprint: "n" });
    const deduped = await run([general, sibling, repeat], { groups: [[0, 1], [0, 2]] }).result;
    expect(deduped.merged).toBe(1);
    expect(deduped.findings.map((f) => f.fingerprint).sort()).toEqual(["g", "g2"]);
  });

  it("never asks about a pass's report beside a finding that pass is already behind", async () => {
    const lensed = mergeAcrossLenses([general, naming], config, new Map([["g", new Set([undefined, "naming"])]]));
    const model = fakeModel({ finding_duplicates: { groups: [[0, 1]] } });
    const deduped = await dedupeAcrossLenses({
      findings: lensed.findings,
      contributors: lensed.contributors,
      generate: model.generate,
      config,
      concurrency: 1,
      maxFindings: config.review.maxFindings,
    });
    expect(model.requests).toHaveLength(0);
    expect(deduped.findings).toHaveLength(2);
  });

  it("checks every group when a reviewer has its own limit, as that cap can lift any group", async () => {
    const top = Array.from({ length: 4 }, (_, i) =>
      finding({ severity: "critical", startLine: 1000 * (i + 1), endLine: 1000 * (i + 1), title: `Top ${i}`, body: "plain", fingerprint: `t${i}` }),
    );
    const limited = resolveConfig({ global: { reviewers: [{ id: "docs", name: "Docs", instructions: "Docs.", maxFindings: 1 }] } }).config;
    const checked = run([...top, general, naming], { groups: [[0, 1]] }, 2, limited);
    expect((await checked.result).merged).toBe(1);
    expect(checked.requests).toHaveLength(1);
  });

  it("reads an answer without groups as none", async () => {
    const deduped = await run([general, naming], {}).result;
    expect(deduped.findings).toHaveLength(2);
    expect(deduped.merged).toBe(0);
  });

  it("keeps the lower fingerprint when no general report is merged", async () => {
    const strong = finding({ reviewer: "naming", severity: "critical", title: "Outcome is lost", body: "plain", fingerprint: "n" });
    const weak = finding({ reviewer: "invariants", startLine: 139, endLine: 139, title: "Saved outcome overwritten", body: "plain", fingerprint: "i" });
    const deduped = await run([strong, weak], { groups: [[0, 1]] }).result;
    expect(deduped.findings.map((f) => [f.reviewer, f.fingerprint])).toEqual([["naming", "i"]]);
  });

  it("keeps every finding and warns when the call fails", async () => {
    const deduped = await run([general, naming], new Error("model down")).result;
    expect(deduped.findings).toHaveLength(2);
    expect(deduped.merged).toBe(0);
    expect(deduped.warnings).toEqual(["Duplicate check failed for 1 group, kept as reported: model down"]);
  });
});

// What a dismissal and a demotion need from a merge (lensDedupe.ts mergeInto).
describe("merged fingerprints", () => {
  // What a folded report's fingerprint becomes if it comes back alone and demoted.
  const demoted = (f: Finding) => fingerprint({ file: f.file, category: f.category, kind: "verification_needed", title: f.title });

  it("records the folded fingerprints of a title merge, demoted ones included, never the kept one", () => {
    const twin = finding({ reviewer: "naming", severity: "major", title: "A running draft can overwrite the privacy decision", fingerprint: "n" });
    const merged = mergeAcrossLenses([general, twin], config);
    expect(merged.findings.map((f) => [f.fingerprint, f.mergedFingerprints])).toEqual([["g", ["n", demoted(twin)].sort()]]);
  });

  it("collects every fingerprint of a model merge, across both steps", async () => {
    const deduped = await run([general, naming, invariants, callSite], { groups: [[0, 1, 2, 3]] }).result;
    const folded = ["c", "i", "n", ...[naming, invariants, callSite].map(demoted)].sort();
    expect(deduped.findings.map((f) => [f.fingerprint, f.mergedFingerprints])).toEqual([["g", folded]]);
  });

  it("keeps a merged finding under the kind it shows", () => {
    const real = (title: string, kind: Finding["kind"]) => fingerprint({ file: general.file, category: "logic", kind, title });
    // The general pass's report was demoted; the specialist's stronger one was not.
    const weak = finding({ kind: "verification_needed", fingerprint: real(general.title, "verification_needed") });
    const strong = finding({ ...invariants, fingerprint: real(invariants.title, "potential_issue") });
    const [merged] = mergeAcrossLenses([weak, { ...strong, title: "A running draft can overwrite a privacy decision already saved" }], config).findings;
    expect(merged!.kind).toBe("potential_issue");
    // What the general pass's report is when it comes back undemoted, alone or merged.
    expect(merged!.fingerprint).toBe(real(general.title, "potential_issue"));
    expect(merged!.mergedFingerprints).toContain(real(general.title, "verification_needed"));
  });

  describe("a merge landing on another finding's fingerprint", () => {
    const real = (title: string, kind: Finding["kind"]) => fingerprint({ file: general.file, category: "logic", kind, title });
    // The general pass made one title twice in the file: demoted where the
    // specialist also reported it, proven further down. Lifting the demoted
    // report to the specialist's kind lands on the proven one's fingerprint.
    const weak = finding({ kind: "verification_needed", fingerprint: real(general.title, "verification_needed") });
    const elsewhere = finding({ startLine: 400, endLine: 402, body: "No names in common.", fingerprint: real(general.title, "potential_issue") });

    it("folds the two into one when titles matched", () => {
      const strong = finding({ ...invariants, title: "A running draft can overwrite a privacy decision already saved", fingerprint: "i" });
      const merged = mergeAcrossLenses([weak, elsewhere, strong], config);
      expect(merged.findings).toHaveLength(1);
      expect(merged.merged).toBe(2);
      const [kept] = merged.findings;
      expect(kept!.fingerprint).toBe(real(general.title, "potential_issue"));
      expect(kept!.mergedFingerprints).toContain(real(general.title, "verification_needed"));
      expect([...merged.contributors.get(kept!.fingerprint)!]).toEqual(expect.arrayContaining([undefined, "invariants"]));
    });

    it("folds the two into one when the model merged them, with verification off", async () => {
      const strong = finding({ ...naming, severity: "major", fingerprint: real(naming.title, "potential_issue") });
      const off = { ...config, review: { ...config.review, verify: "off" as const } };
      const { result, requests } = run([weak, elsewhere, strong], { groups: [[0, 1]] }, config.review.maxFindings, off);
      const deduped = await result;
      // Only the two reports at line 137 were shown together.
      expect(requests).toHaveLength(1);
      expect(requests[0]!.prompt).not.toContain("No names in common.");
      expect(deduped.findings.map((f) => f.fingerprint)).toEqual([real(general.title, "potential_issue")]);
      expect(deduped.merged).toBe(2);
      expect([...deduped.contributors.get(real(general.title, "potential_issue"))!]).toEqual(expect.arrayContaining([undefined, "naming"]));
    });
  });

  it("collapses findings on one fingerprint as fingerprint duplicates, and leaves distinct ones alone", () => {
    const kept = finding({ confidence: 0.95, mergedFingerprints: ["a"] });
    const twin = finding({ startLine: 400, endLine: 400, source: "rule", ruleId: "no-overwrite", confidence: 0.5, mergedFingerprints: ["b"] });
    const collapsed = collapseFingerprints([kept, twin], [new Set([undefined]), new Set(["naming"])], config);
    expect(collapsed.merged).toBe(1);
    expect(collapsed.findings).toEqual([expect.objectContaining({ confidence: 0.95, source: "rule", ruleId: "no-overwrite", mergedFingerprints: ["a", "b"] })]);
    expect([...collapsed.passes[0]!]).toEqual([undefined, "naming"]);

    const distinct = [general, naming];
    const untouched = collapseFingerprints(distinct, [new Set([undefined]), new Set(["naming"])], config);
    expect(untouched.merged).toBe(0);
    expect(untouched.findings).toEqual(distinct);
  });

  it("leaves an unmerged finding without them", () => {
    expect(mergeAcrossLenses([general], config).findings[0]!.mergedFingerprints).toBeUndefined();
  });

  it("keeps a maintainability report apart from the bug it sits on", () => {
    const refactor = finding({ reviewer: "maintainability", category: "maintainability", title: "A running draft can overwrite a privacy decision twice over", fingerprint: "m" });
    expect(mergeAcrossLenses([general, refactor], config).findings).toHaveLength(2);
  });

  it("demotes a merged finding under its anchor, not the words it shows", async () => {
    const real = (title: string) => fingerprint({ file: general.file, category: "logic", kind: "potential_issue", title });
    const anchored = finding({ fingerprint: real(general.title) });
    const stronger = finding({ ...invariants, fingerprint: real(invariants.title) });
    const [merged] = (await run([anchored, stronger], { groups: [[0, 1]] }).result).findings;
    // The invariants report's words are shown under the general pass's fingerprint.
    expect(merged!.title).toBe(invariants.title);
    expect(merged!.anchor).toEqual({ title: general.title, category: "logic" });
    const demoted = demoteFinding(merged!, makeChangeSet());
    expect(demoted.fingerprint).toBe(fingerprint({ file: general.file, category: "logic", kind: "verification_needed", title: general.title }));
  });

  it("carries no anchor when the kept report's words match its fingerprint", async () => {
    const strong = finding({ severity: "critical" });
    const [merged] = (await run([strong, naming], { groups: [[0, 1]] }).result).findings;
    expect(merged!.anchor).toBeUndefined();
  });
});
