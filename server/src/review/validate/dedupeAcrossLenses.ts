import type { Config } from "../config/schema.ts";
import { mapLimit } from "../core/mapLimit.ts";
import type { Finding, LlmUsage } from "../core/models.ts";
import { judgeDuplicates } from "../llm/dedupe.ts";
import { errorMessage, failedUsage, spentBy, type Generate } from "../llm/providers.ts";
import { mergeInto, sharedWithGeneral, type Contributors } from "./lensDedupe.ts";
import { compareFindings } from "./validator.ts";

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
}

export interface DedupeResult {
  findings: Finding[];
  merged: number;
  shared: Set<string>;
  usage: LlmUsage[];
  warnings: string[];
}

type Passes = Set<string | undefined>;

function disjoint(a: Passes, b: Passes): boolean {
  for (const pass of a) if (b.has(pass)) return false;
  return true;
}

// Words findings put in backticks that name no particular code. Linking on
// them would chain unrelated findings into one oversized group, which
// DEDUPE_MAX_GROUP then cuts short, so real repeats go uncompared.
const COMMON_NAMES = new Set(["null", "undefined", "true", "false", "this", "self", "await", "async", "return", "const", "let", "var", "new", "void", "None", "nil"]);
// Something that reads as code: a name, member access, path or call.
const IDENTIFIER_LIKE = /^[A-Za-z_$][\w$.\/:-]*(\(\))?$/;

// Identifiers a finding names in backticks: one report names the function at
// fault, another its caller's line, and both name the function.
function identifiers(finding: Finding): Set<string> {
  const text = `${finding.title}\n${finding.body}\n${finding.evidenceNote}`;
  const names = [...text.matchAll(/`([^`\n]{3,80})`/g)].map((match) => match[1]!.trim());
  return new Set(names.filter((name) => name.length >= 3 && IDENTIFIER_LIKE.test(name) && !COMMON_NAMES.has(name)));
}

function near(a: Finding, b: Finding): boolean {
  return a.startLine <= b.endLine + DEDUPE_LINE_WINDOW && b.startLine <= a.endLine + DEDUPE_LINE_WINDOW;
}

// Findings worth comparing: in one file, from passes that share none, and close
// together or naming the same identifier. Grouped transitively, so three passes
// reporting one problem are shown together. No group, no model call: a review
// without extra passes never has one.
export function candidateGroups(findings: Finding[], passesOf: (finding: Finding) => Passes): Finding[][] {
  const parent = findings.map((_, i) => i);
  const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i]!)));
  const names = findings.map(identifiers);
  for (let i = 0; i < findings.length; i += 1) {
    for (let j = i + 1; j < findings.length; j += 1) {
      const a = findings[i]!;
      const b = findings[j]!;
      if (a.file !== b.file || !disjoint(passesOf(a), passesOf(b))) continue;
      if (near(a, b) || [...names[i]!].some((name) => names[j]!.has(name))) parent[root(i)] = root(j);
    }
  }
  const components = new Map<number, Finding[]>();
  findings.forEach((finding, i) => components.set(root(i), [...(components.get(root(i)) ?? []), finding]));
  return [...components.values()]
    .filter((group) => group.length > 1)
    .map((group) => [...group].sort(compareFindings).slice(0, DEDUPE_MAX_GROUP));
}

// Merges the reports mergeAcrossLenses could not match by title: the model is
// shown each group of nearby reports from different passes and names the ones
// that describe one root cause. The same limits apply as for a title match:
// two reports from one pass are never merged, the stronger report is kept,
// and the general pass keeps its report on a tie. A failed call keeps its
// group as reported. It runs whatever review.verify says: it uses the verify
// model and files its usage under verify, but merging repeats is not
// verification.
export async function dedupeAcrossLenses(input: DedupeInput): Promise<DedupeResult> {
  const { findings, contributors } = input;
  const passesOf = (finding: Finding): Passes => contributors.get(finding.fingerprint) ?? new Set([finding.reviewer]);
  const groups = candidateGroups(findings, passesOf);
  const result: DedupeResult = { findings, merged: 0, shared: sharedWithGeneral(findings, findings.map(passesOf)), usage: [], warnings: [] };
  if (!groups.length) return result;

  const failures: string[] = [];
  const answers = await mapLimit(groups, input.concurrency, async (group) => {
    try {
      const judged = await judgeDuplicates(input.generate, group, input.config);
      result.usage.push(...judged.failedUsage, judged.usage);
      result.warnings.push(...judged.warnings);
      return judged.groups;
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
      used.add(members[0]!);
      for (const i of members.slice(1)) {
        const index = findings.indexOf(group[i]!);
        if (removed.has(findings[index]!) || !disjoint(passes[target]!, passes[index]!)) continue;
        mergeInto(kept, passes, target, kept[index]!, passes[index]!);
        removed.add(findings[index]!);
        used.add(i);
        result.merged += 1;
      }
    }
  });

  if (failures.length) {
    const count = failures.length === 1 ? "1 group" : `${failures.length} groups`;
    result.warnings.push(`Duplicate check failed for ${count}, kept as reported: ${failures[0]}`);
  }
  const survivors = kept.flatMap((finding, i) => (removed.has(findings[i]!) ? [] : [{ finding, passes: passes[i]! }]));
  result.findings = survivors.map((entry) => entry.finding).sort(compareFindings);
  result.shared = sharedWithGeneral(
    survivors.map((entry) => entry.finding),
    survivors.map((entry) => entry.passes),
  );
  return result;
}
