import type { Config } from "../config/schema.ts";
import { mapLimit } from "../core/mapLimit.ts";
import type { Finding, LlmUsage } from "../core/models.ts";
import { judgeDuplicates } from "../llm/dedupe.ts";
import { passKey, type PassKey } from "../llm/lenses.ts";
import { errorMessage, failedUsage, spentBy, type Generate } from "../llm/providers.ts";
import { collapseFingerprints, disjoint, mergeableCategories, mergeInto, type Contributors } from "./lensDedupe.ts";
import { compareFindings } from "./validator.ts";
import { verifies } from "./verify.ts";

// How close (in lines) two reports from different passes must be before the
// model is asked whether they are one problem. A flaw and the line it breaks
// are rarely far apart; reports further away are linked only by a shared
// identifier.
export const DEDUPE_LINE_WINDOW = 10;
// The most findings shown in one call: enough for every pass of a deep review
// to have reported one problem, small enough for the model to compare them.
export const DEDUPE_MAX_GROUP = 8;

export interface DedupeInput {
  findings: Finding[];
  contributors: Contributors;
  generate: Generate;
  config: Config;
  concurrency: number;
  // review.max_findings: groups ranked far below it are not worth a call.
  maxFindings: number;
}

export interface DedupeResult {
  findings: Finding[];
  merged: number;
  // Which passes each kept finding stands for, for capPerReviewer.
  contributors: Contributors;
  usage: LlmUsage[];
  warnings: string[];
}

type Passes = Set<string | undefined>;

// Words findings put in backticks that name no particular code. Linking on
// them would chain unrelated findings into one oversized group, which
// DEDUPE_MAX_GROUP then cuts short, so real repeats go uncompared.
const COMMON_NAMES = new Set(["null", "undefined", "true", "false", "this", "self", "await", "async", "return", "const", "let", "var", "new", "void", "None", "nil"]);
// Something that reads as code: a name, member access, path or call.
const IDENTIFIER_LIKE = /^[A-Za-z_$][\w$.\/:-]*(\(\))?$/;

// Identifiers a finding names in backticks: one report names the function at
// fault, another its caller's line, and both name the function. The finding's
// own file is left out: most findings in a file name it, so it links nothing.
function identifiers(finding: Finding): Set<string> {
  const ownFile = new Set([finding.file, finding.file.split("/").pop()]);
  const text = `${finding.title}\n${finding.body}\n${finding.evidenceNote}`;
  const names = [...text.matchAll(/`([^`\n]{3,80})`/g)].map((match) => match[1]!.trim());
  return new Set(names.filter((name) => name.length >= 3 && IDENTIFIER_LIKE.test(name) && !COMMON_NAMES.has(name) && !ownFile.has(name)));
}

function near(a: Finding, b: Finding): boolean {
  return a.startLine <= b.endLine + DEDUPE_LINE_WINDOW && b.startLine <= a.endLine + DEDUPE_LINE_WINDOW;
}

// Indices 0..count-1 grouped transitively by `linked`.
function components(count: number, linked: (i: number, j: number) => boolean): number[][] {
  const parent = Array.from({ length: count }, (_, i) => i);
  const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i]!)));
  for (let i = 0; i < count; i += 1) {
    for (let j = i + 1; j < count; j += 1) if (linked(i, j)) parent[root(i)] = root(j);
  }
  const groups = new Map<number, number[]>();
  for (let i = 0; i < count; i += 1) groups.set(root(i), [...(groups.get(root(i)) ?? []), i]);
  return [...groups.values()];
}

// Findings worth comparing: in one file, from passes that share none, in
// categories that could be one problem (mergeableCategories), and close
// together or naming the same identifier. Grouped transitively, so three
// passes reporting one problem are shown together. A group too big for one
// call is regrouped on nearness alone, as shared names are what chain a busy
// file into one group; only a group still too big after that is cut to its
// strongest DEDUPE_MAX_GROUP. No group, no model call: a review without extra
// passes never has one.
export function candidateGroups(
  findings: Finding[],
  passesOf: (finding: Finding) => Passes,
  key?: PassKey,
): Finding[][] {
  const names = findings.map(identifiers);
  const comparable = (a: Finding, b: Finding): boolean =>
    a.file === b.file && mergeableCategories(a.category, b.category) && disjoint(passesOf(a), passesOf(b), key);
  const linked = components(findings.length, (i, j) => {
    const a = findings[i]!;
    const b = findings[j]!;
    return comparable(a, b) && (near(a, b) || [...names[i]!].some((name) => names[j]!.has(name)));
  });
  return linked
    .flatMap((indices) => {
      if (indices.length <= DEDUPE_MAX_GROUP) return [indices];
      const members = indices.map((i) => findings[i]!);
      return components(members.length, (i, j) => comparable(members[i]!, members[j]!) && near(members[i]!, members[j]!)).map((sub) =>
        sub.map((k) => indices[k]!),
      );
    })
    .filter((indices) => indices.length > 1)
    .map((indices) => indices.map((i) => findings[i]!).sort(compareFindings).slice(0, DEDUPE_MAX_GROUP));
}

// Merges the reports mergeAcrossLenses could not match by title: the model is
// shown each group of nearby reports from different passes and names the ones
// that describe one root cause. The same limits apply as for a title match:
// two reports from one pass (a grouped specialist pass counting as one) are
// never merged, the stronger report is kept, and the general pass keeps its
// report on a tie. A failed call keeps its
// group as reported. It runs whatever review.verify says, as merging repeats
// is not verification, and files its usage under verify. It calls the verify
// model only when verification runs, and the review model otherwise: runJob
// checks a verify model before the job only when that pass is on, so one left
// set while it is off may no longer work.
//
// A group with no member among the first 2 * maxFindings is skipped: a merge
// only removes a finding, so such a group could reach the cap only after more
// than maxFindings merges above it, and checking it would mostly pay for
// findings the cap drops anyway. That bound holds only without per-reviewer
// limits: capPerReviewer runs between this step and the review-wide cap and
// can drop any number of findings ranked above a group, so with a limit set
// every group is checked.
export async function dedupeAcrossLenses(input: DedupeInput): Promise<DedupeResult> {
  const { findings, contributors } = input;
  const passesOf = (finding: Finding): Passes => contributors.get(finding.fingerprint) ?? new Set([finding.reviewer]);
  const rank = new Map([...findings].sort(compareFindings).map((finding, i) => [finding, i]));
  const reachable = input.config.reviewers.some((reviewer) => reviewer.maxFindings) ? Infinity : 2 * input.maxFindings;
  const key = passKey(input.config);
  const groups = candidateGroups(findings, passesOf, key).filter((group) => group.some((finding) => rank.get(finding)! < reachable));
  const result: DedupeResult = { findings, merged: 0, contributors, usage: [], warnings: [] };
  if (!groups.length) return result;

  const models = verifies(input.config) ? "verify" : "review";
  const failures: string[] = [];
  const answers = await mapLimit(groups, input.concurrency, async (group) => {
    try {
      const judged = await judgeDuplicates(input.generate, group, input.config, models);
      result.usage.push(...judged.failedUsage, judged.usage);
      result.warnings.push(...judged.warnings);
      // A Generate that skips schema parsing (the preview's sample model, a
      // test fake) may answer without groups: that means none.
      return Array.isArray(judged.groups) ? judged.groups : [];
    } catch (err) {
      result.usage.push(...failedUsage(spentBy(err), "verify"));
      failures.push(errorMessage(err));
      return [];
    }
  });

  // `kept` and `passes` are indexed like `findings`: a merge swaps in the
  // stronger report where the group's first member was, and `removed` holds
  // the reports folded into another.
  const removed = new Set<Finding>();
  const kept: Finding[] = [...findings];
  const passes: Passes[] = findings.map((finding) => new Set(passesOf(finding)));
  groups.forEach((group, g) => {
    const used = new Set<number>();
    for (const indices of answers[g]!) {
      const answered = [...new Set(indices)].filter((i) => i >= 0 && i < group.length && !used.has(i));
      if (answered.length < 2) continue;
      // The general pass keeps its report on a tie, as in mergeAcrossLenses:
      // the model's order says nothing about which report to keep.
      const general = answered.find((i) => passes[findings.indexOf(group[i]!)]!.has(undefined));
      const members = general === undefined ? answered : [general, ...answered.filter((i) => i !== general)];
      const target = findings.indexOf(group[members[0]!]!);
      // The target is used only once something merged into it: one that took
      // nothing stays free for the model's next group.
      let mergedAny = false;
      for (const i of members.slice(1)) {
        const index = findings.indexOf(group[i]!);
        // Checked again so that no model answer can merge what
        // candidateGroups keeps apart.
        if (
          removed.has(findings[index]!) ||
          !disjoint(passes[target]!, passes[index]!, key) ||
          !mergeableCategories(kept[target]!.category, kept[index]!.category)
        )
          continue;
        mergeInto(kept, passes, target, kept[index]!, passes[index]!, input.config);
        removed.add(findings[index]!);
        used.add(i);
        mergedAny = true;
        result.merged += 1;
      }
      if (mergedAny) used.add(members[0]!);
    }
  });

  if (failures.length) {
    const count = failures.length === 1 ? "1 group" : `${failures.length} groups`;
    result.warnings.push(`Duplicate check failed for ${count}, kept as reported: ${failures[0]}`);
  }
  const survivors = kept.flatMap((finding, i) => (removed.has(findings[i]!) ? [] : [{ finding, passes: passes[i]! }]));
  // A merge can land on the fingerprint of a finding outside its group.
  const collapsed = collapseFingerprints(
    survivors.map((entry) => entry.finding),
    survivors.map((entry) => entry.passes),
    input.config,
  );
  result.merged += collapsed.merged;
  // Before sorting, which reorders the findings but not their passes.
  result.contributors = new Map(collapsed.findings.map((finding, i) => [finding.fingerprint, collapsed.passes[i]!]));
  result.findings = collapsed.findings.sort(compareFindings);
  return result;
}
