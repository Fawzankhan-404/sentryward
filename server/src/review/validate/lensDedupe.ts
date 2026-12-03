import type { Config } from "../config/schema.ts";
import { fingerprint } from "../core/fingerprint.ts";
import type { Finding } from "../core/models.ts";
import type { Category } from "../core/severity.ts";
import { passKey, type PassKey } from "../llm/lenses.ts";
import { compareFindings, mergeDuplicate } from "./validator.ts";

// How much two titles must share (Jaccard over their words) before reports on
// overlapping lines count as one problem. Overlapping lines alone are not
// enough: two different bugs often sit on the same lines, and merging them
// would silently lose one. Tuned with the evals (npm run eval -- --deep).
export const TITLE_OVERLAP = 0.5;

// Words too common in finding titles to say what the problem is.
const STOPWORDS = new Set(["a", "an", "the", "of", "to", "in", "on", "for", "is", "be", "can", "may", "not", "and", "or", "when", "with", "without"]);

function words(title: string): Set<string> {
  return new Set(
    title
      .toLowerCase()
      .split(/[^a-z0-9_]+/)
      .filter((word) => word.length > 1 && !STOPWORDS.has(word)),
  );
}

export function titleOverlap(a: string, b: string): number {
  const left = words(a);
  const right = words(b);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return shared / (left.size + right.size - shared);
}

// Categories that name something around a defect rather than the defect
// itself: a report that a bug has no test, or that its code is duplicated,
// shares the bug's words and lines, but needs its own fix, so merging the two
// would lose one.
const GAP_CATEGORIES: ReadonlySet<Category> = new Set(["testing", "docs", "style", "maintainability"]);

// Whether two reports could be one problem by their categories, for the model
// step (dedupeAcrossLenses.ts): specialists file one flaw under different
// defect categories (a `bug` from one pass is a `logic` finding from
// another), so those may be shown to the model together. A gap category
// merges only with itself.
export function mergeableCategories(a: Category, b: Category): boolean {
  return a === b || (!GAP_CATEGORIES.has(a) && !GAP_CATEGORIES.has(b));
}

// A merge by title alone needs one category: two different defects on the
// same lines can share most of their title words ("Missing authorization
// check in `f`" and "Missing null check in `f`"), and with nothing but the
// words to go on, merging them would silently lose one. Reports in different
// defect categories are left to the model step, which reads them.
function sameProblem(a: Finding, b: Finding): boolean {
  return (
    a.file === b.file &&
    a.category === b.category &&
    a.startLine <= b.endLine &&
    b.startLine <= a.endLine &&
    titleOverlap(a.title, b.title) >= TITLE_OVERLAP
  );
}

// Which passes reported each kept problem (undefined is the general pass),
// keyed by the kept report's fingerprint.
export type Contributors = Map<string, Set<string | undefined>>;

// Whether no pass is behind both sets. `key` says which pass a reviewer ran
// in (llm/lenses.ts passKey): the members of a grouped specialist pass are
// one pass.
export function disjoint(
  a: ReadonlySet<string | undefined>,
  b: ReadonlySet<string | undefined>,
  key: PassKey = (reviewer) => reviewer,
): boolean {
  const keys = new Set([...b].map(key));
  for (const pass of a) if (keys.has(key(pass))) return false;
  return true;
}

export interface LensMerge {
  findings: Finding[];
  merged: number;
  contributors: Contributors;
}

// Folds `finding` into the kept report at `index`. The kept report can be
// swapped for a stronger one, so its own reviewer does not say who already
// contributed: checking it alone would let a pass merge a second report once
// another pass's report replaced its first. Merged as fingerprint duplicates
// are (mergeDuplicate): this runs before the claim checks, so the kept report
// keeps its claim only if its twin made one too, or a refuted claim would
// drop a problem the twin reported without one. Shared with the model step
// (dedupeAcrossLenses.ts), so both merge the same way.
//
// The merged report keeps an anchor fingerprint, not necessarily the stronger
// report's: the general pass's when it is behind either side, otherwise the
// lower of the two. Which report is stronger, and whether the model groups
// them at all, can change from run to run; the general pass's report is the
// one a rerun most likely makes again, alone or merged. So a rerun keeps the
// finding's thread open instead of resolving it and posting the bug again.
// Every other fingerprint folded in is kept in mergedFingerprints: the anchor
// alone cannot carry a dismissal, as the next run drops the dismissed report
// before any merge and its twin would come back on its own. A folded report's
// verification_needed fingerprint is kept too: a twin that comes back alone
// may be demoted on the way (validateFindings or verify), and a dismissal must
// still cover it. `anchor` keeps the title and category the fingerprint was
// computed from, for demoteFinding.
//
// The fingerprint follows the kind the merged report shows, not the anchor
// report's: kind is part of a fingerprint, and the stronger report's kind is
// the one published. Kept under the anchor report's own (verification_needed,
// say) while showing a potential_issue, the finding would move to another
// fingerprint, resolve and post again, the next time the general pass makes
// its report without being demoted. The anchor report's own fingerprint is
// then folded in like the rest.
export function mergeInto(
  kept: Finding[],
  passes: Set<string | undefined>[],
  index: number,
  finding: Finding,
  from: Set<string | undefined>,
  config: Config,
): void {
  const current = kept[index]!;
  const anchored = anchorFingerprint(current.fingerprint, passes[index]!, finding.fingerprint, from);
  const anchorReport = anchored === current.fingerprint ? current : finding;
  const source = fingerprintSource(anchorReport);
  const shown = mergeDuplicate(current, finding, config);
  const print =
    shown.kind === anchorReport.kind
      ? anchored
      : fingerprint({ file: shown.file, category: source.category, kind: shown.kind, title: source.title });
  const merged: Finding = { ...shown, fingerprint: print };
  const folded = new Set([
    ...(current.mergedFingerprints ?? []),
    ...(finding.mergedFingerprints ?? []),
    current.fingerprint,
    finding.fingerprint,
  ]);
  for (const report of [current, finding]) {
    if (report === anchorReport || report.kind === "verification_needed") continue;
    const { title, category } = fingerprintSource(report);
    folded.add(fingerprint({ file: report.file, category, kind: "verification_needed", title }));
  }
  folded.delete(print);
  const { anchor: _anchor, mergedFingerprints: _merged, ...rest } = merged;
  kept[index] = {
    ...rest,
    ...(folded.size ? { mergedFingerprints: [...folded].sort() } : {}),
    ...(source.title !== rest.title || source.category !== rest.category ? { anchor: source } : {}),
  };
  for (const pass of from) passes[index]!.add(pass);
}

// Folds findings a merge left on one fingerprint into one. mergeInto
// recomputes the fingerprint for the kind a merged report shows, and that can
// be the fingerprint of another finding still in the list: the general pass
// may report one title twice in a file, once demoted, and a merge that lifts
// the demoted one lands on the other. Two findings on one fingerprint would
// fail the findings table's unique key in syncFindings, and the verifier only
// collapses them when it has findings to check. Merged as validateFindings
// merges fingerprint duplicates (mergeDuplicate), which never asks which
// passes made them, as a fingerprint leaves lines out: they are one problem
// by the same rule. `passes` is indexed like `findings`.
export function collapseFingerprints(
  findings: Finding[],
  passes: Set<string | undefined>[],
  config: Config,
): { findings: Finding[]; passes: Set<string | undefined>[]; merged: number } {
  const at = new Map<string, number>();
  const kept: Finding[] = [];
  const keptPasses: Set<string | undefined>[] = [];
  let merged = 0;
  findings.forEach((finding, i) => {
    const index = at.get(finding.fingerprint);
    if (index === undefined) {
      at.set(finding.fingerprint, kept.length);
      kept.push(finding);
      keptPasses.push(new Set(passes[i]!));
      return;
    }
    kept[index] = mergeDuplicate(kept[index]!, finding, config);
    for (const pass of passes[i]!) keptPasses[index]!.add(pass);
    merged += 1;
  });
  return { findings: kept, passes: keptPasses, merged };
}

// The title and category a finding's fingerprint was computed from.
function fingerprintSource(finding: Finding): NonNullable<Finding["anchor"]> {
  return finding.anchor ?? { title: finding.title, category: finding.category };
}

function anchorFingerprint(a: string, aPasses: ReadonlySet<string | undefined>, b: string, bPasses: ReadonlySet<string | undefined>): string {
  if (aPasses.has(undefined)) return a;
  if (bPasses.has(undefined)) return b;
  return a < b ? a : b;
}

// A deep review asks several passes about the same lines, so one problem can
// come back in different words: the fingerprint (exact title) does not catch
// that. Only reports from different passes are merged (the members of a
// grouped specialist pass are one pass, passKey), so this never changes what
// a review without deep mode reports. The general pass is considered
// first and keeps its report on a tie. Returned in compareFindings order, as
// the cap that follows expects. `contributors` says which passes each kept
// report stands for, for the model step that merges the rewordings too
// different for titles to match, and for the per-reviewer limits after it.
// `reported` (validateFindings' `passes`) names every pass behind each
// finding already merged by fingerprint; without it, a finding stands for its
// own reviewer alone.
export function mergeAcrossLenses(
  findings: Finding[],
  config: Config,
  reported?: ReadonlyMap<string, ReadonlySet<string | undefined>>,
): LensMerge {
  const own = (finding: Finding): Set<string | undefined> => new Set(reported?.get(finding.fingerprint) ?? [finding.reviewer]);
  const key = passKey(config);
  const ordered = findings.map((finding) => ({ finding, from: own(finding) }));
  ordered.sort((a, b) => Number(!a.from.has(undefined)) - Number(!b.from.has(undefined)));
  const kept: Finding[] = [];
  const passes: Set<string | undefined>[] = [];
  let merged = 0;
  for (const { finding, from } of ordered) {
    const index = kept.findIndex((other, i) => disjoint(passes[i]!, from, key) && sameProblem(other, finding));
    if (index === -1) {
      kept.push(finding);
      passes.push(from);
      continue;
    }
    mergeInto(kept, passes, index, finding, from, config);
    merged += 1;
  }
  const collapsed = collapseFingerprints(kept, passes, config);
  // Both before sorting, which reorders the findings but not their passes.
  const contributors: Contributors = new Map(collapsed.findings.map((finding, i) => [finding.fingerprint, collapsed.passes[i]!]));
  return { findings: collapsed.findings.sort(compareFindings), merged: merged + collapsed.merged, contributors };
}
