import { createHash } from "node:crypto";
import picomatch from "picomatch";
import type { Config, Specialist } from "../config/schema.ts";
import type { ChangeSet, RiskyArea } from "../core/models.ts";
import { SUPPORT_PATH, TEST_PATH } from "../context/chunk.ts";

// A lens is one way of looking at a planned chunk. Every chunk gets the
// general pass; a deep review (review.deep) adds one specialist pass per chunk
// for each selected specialist, each told to look for one kind of defect
// only, and every enabled custom reviewer (config.reviewers) adds one per
// chunk holding a file it covers. Narrow instructions find what a general
// pass skims over, at the cost of one additional pass per lens, which may make
// multiple model calls in agentic mode.
export interface Lens {
  // "general" for the general pass, otherwise the specialist's or custom
  // reviewer's id. The schema keeps custom ids apart from the built-in ones.
  id: string;
  kind: "general" | "specialist" | "custom";
  // What the pass looks for, appended to the system prompt. A specialist's is
  // written here; a saved custom reviewer's comes from the dashboard or base
  // revision, while a trial accepts it from an authorized settings editor's
  // request. Both are treated as trusted like repository guidance and rules.
  instructions?: string;
  // A custom reviewer's display name, and the globs over file paths it
  // covers (absent: every reviewed file).
  name?: string;
  paths?: string[];
  // A grouped specialist pass (review.deep.passes: grouped): the specialists
  // it asks for, each finding naming one of them. Its id joins them with "+"
  // and only tags the pass's usage; findings carry the member's id.
  members?: Specialist[];
}

export const GENERAL_LENS: Lens = { id: "general", kind: "general" };

// One kind of defect each. They say what to look for and, as importantly, what
// to leave to the general pass, so the specialists do not repeat its findings.
export const SPECIALIST_INSTRUCTIONS: Record<Specialist, string> = {
  naming:
    "Code whose name, comment, log message or error message says one thing while the code does another: a function named for checking that also mutates, a flag whose meaning is inverted, a message describing the wrong condition, a comment the change made false.",
  invariants:
    "Broken invariants and concurrency defects: state that must stay consistent (a counter and a list, a cache and its source, two related columns) updated on one path but not another; check-then-act races; shared state mutated without the lock or transaction the surrounding code uses; assumptions about ordering between concurrent operations.",
  boundaries:
    "Boundary, index and ordering assumptions: off-by-one errors, inclusive versus exclusive ranges, empty and single-element inputs, the first and last page or item, integer overflow or truncation, time zones and date boundaries, and code that assumes a sort order, a unique key or a non-empty result it is not given.",
  contracts:
    "A changed contract whose users were not updated: a function, method, type, response shape, event payload, configuration key or database column whose signature, meaning, return value, thrown errors or nullability changed while a caller, consumer, serializer or test still relies on the old behaviour. Use the CONTEXT blocks and the list of files in the change to find those users.",
  tests:
    "Tests that would still pass if the behaviour they cover broke: assertions that cannot fail, mocks that replace the code under test, expectations copied from the implementation, asserting only that no error was thrown, a changed behaviour whose existing test was weakened or deleted, and a new branch the tests never reach. Report on the test lines, or on the changed code a test should cover.",
  leaks:
    "Data leaking where it should not go: secrets, tokens, passwords, personal data or internal identifiers written to logs, error messages, API responses, analytics events, URLs or client-side code; error details or stack traces returned to callers; fields added to a response or serializer without checking who may see them.",
  consistency:
    "Changed files that disagree with each other: a value renamed or added in one file and used under the old or a different name in another, a schema or migration that does not match the code using it, client and server disagreeing on a field or route, a constant or default changed in one place but not its copies. Use the list of files in the change to see what else was changed.",
};

// Whether this review runs the specialists. "auto" decides from the risky
// areas of the files the run reviews; `auto` is set only then, so the result
// can say why deep review did or did not run.
export interface DeepDecision {
  run: boolean;
  auto?: { matched: RiskyArea[] };
}

export function deepDecision(config: Config, areas: RiskyArea[]): DeepDecision {
  const { enabled, autoOn } = config.review.deep;
  if (enabled !== "auto") return { run: enabled };
  const matched = areas.filter((area) => autoOn.includes(area.kind));
  return { run: matched.length > 0, auto: { matched } };
}

// The passes a grouped deep review shares among the specialists. Each group
// pairs defects found by reading the same things: names and messages next to
// what flows into them; state and the edges it is checked at; and what other
// files (callers, copies, tests) expect of the change. Three passes instead of
// seven, each resending the chunk's prefix once. Every specialist is in one.
export const SPECIALIST_GROUPS: Specialist[][] = [
  ["naming", "leaks"],
  ["invariants", "boundaries"],
  ["contracts", "consistency", "tests"],
];

function specialistLens(id: Specialist): Lens {
  return { id, kind: "specialist", instructions: SPECIALIST_INSTRUCTIONS[id] };
}

// The pass for some specialists: a plain specialist lens for one, a group for
// several, none for none. Used both for the planned groups and for a group
// narrowed to the specialists that apply to one chunk.
export function specialistPass(members: Specialist[]): Lens | undefined {
  if (members.length === 0) return undefined;
  if (members.length === 1) return specialistLens(members[0]!);
  return { id: members.join("+"), kind: "specialist", members };
}

// Which pass a reviewer's findings came from, for the cross-pass merges
// (validate/lensDedupe.ts), which never merge two reports from one pass. In a
// grouped review a specialist stands for its group: the members share one
// call, and a call told to report each problem once means two problems by two
// reports, whichever member it filed them under. The general pass
// (undefined) and custom reviewers are their own pass. A group narrowed by
// scope "relevant" still counts as its planned group.
export type PassKey = (reviewer: string | undefined) => string | undefined;

export function passKey(config: Config): PassKey {
  if (config.review.deep.passes !== "grouped") return (reviewer) => reviewer;
  const groupOf = new Map<string, string>(SPECIALIST_GROUPS.flatMap((group) => group.map((id) => [id, group.join("+")] as const)));
  return (reviewer) => (reviewer === undefined ? undefined : (groupOf.get(reviewer) ?? reviewer));
}

// The specialists a lens asks for: a group's members, or the one specialist.
export function lensSpecialists(lens: Lens): Specialist[] {
  if (lens.members) return lens.members;
  return lens.kind === "specialist" ? [lens.id as Specialist] : [];
}

// Compared with true, never read as truthy: "auto" is a string.
export function specialistLenses(config: Config, runDeep = config.review.deep.enabled === true): Lens[] {
  if (!runDeep) return [];
  const selected = config.review.deep.specialists;
  if (config.review.deep.passes === "separate") return selected.map(specialistLens);
  return SPECIALIST_GROUPS.flatMap((group) => specialistPass(group.filter((id) => selected.includes(id))) ?? []);
}

// Whether a specialist's kind of defect can be in a chunk, for
// review.deep.scope: relevant. It only rules out a chunk whose kind of file
// the specialist's instructions do not cover, so when in doubt a specialist
// runs. A file is a test, docs, configuration or code (the split the chunk
// planner reads by, with its support files split into docs and
// configuration).
const DOCS_PATH = /\.(md|mdx|txt|rst)$|(^|\/)docs?\//i;

export function specialistApplies(
  id: Specialist,
  chunkPaths: string[],
  reviewedFileCount: number,
): boolean {
  const tests = chunkPaths.some((path) => TEST_PATH.test(path));
  const code = chunkPaths.some((path) => !TEST_PATH.test(path) && !SUPPORT_PATH.test(path));
  const configuration = chunkPaths.some((path) => !TEST_PATH.test(path) && SUPPORT_PATH.test(path) && !DOCS_PATH.test(path));
  switch (id) {
    // Files that disagree with each other, configuration and docs included.
    case "consistency":
      return reviewedFileCount > 1;
    // A secret, token or internal host can be committed in any file: a README
    // example, a test fixture, a config file.
    case "leaks":
      return true;
    // Names, comments and messages; in tests too, and a configuration comment
    // the change made false.
    case "naming":
      return code || tests || configuration;
    case "tests":
      return code || tests;
    // A renamed configuration key is a changed contract.
    case "contracts":
      return code || configuration;
    // Runtime behaviour of shipped code, which tests, docs and configuration
    // do not have.
    case "invariants":
    case "boundaries":
      return code;
  }
}

// The specialist pass a lens becomes over one chunk under scope "relevant":
// the lens unchanged, a narrower group, or nothing when none applies.
export function scopedSpecialistPass(
  lens: Lens,
  chunkPaths: string[],
  reviewedFileCount: number,
): Lens | undefined {
  const members = lensSpecialists(lens);
  const applying = members.filter((id) => specialistApplies(id, chunkPaths, reviewedFileCount));
  if (applying.length === members.length) return lens;
  return specialistPass(applying);
}

// The model a lens's pass runs on: specialists, grouped or not, use
// llm.specialistModel; the general pass and custom reviewers the review model.
export function lensModelPurpose(lens: Lens | undefined): "review" | "specialist" {
  return lens?.kind === "specialist" ? "specialist" : "review";
}

// The OpenAI prompt cache key shared by every pass over one chunk. Hashed, so
// the repository and change it names do not leave for the provider.
export function chunkCacheKey(changeSet: ChangeSet, chunkIndex: number): string {
  const { project, number, headSha } = changeSet.forgeRef;
  return `sw-${createHash("sha256").update(`${project}#${number}@${headSha}:${chunkIndex}`).digest("hex").slice(0, 32)}`;
}

export function customLenses(config: Config): Lens[] {
  return config.reviewers
    .filter((reviewer) => reviewer.enabled !== false)
    .map((reviewer) => ({
      id: reviewer.id,
      kind: "custom",
      name: reviewer.name,
      instructions: reviewer.instructions,
      ...(reviewer.paths?.length ? { paths: reviewer.paths } : {}),
    }));
}

// Every lens a review of this config runs, the general pass first.
export function lensesFor(config: Config, runDeep = config.review.deep.enabled === true): Lens[] {
  return [GENERAL_LENS, ...specialistLenses(config, runDeep), ...customLenses(config)];
}

const matchers = new WeakMap<object, (path: string) => boolean>();

// Whether a lens, or the custom reviewer behind one, looks at this file. Only
// custom reviewers are scoped; the rest cover every reviewed file.
export function lensCovers(scoped: { paths?: string[] }, path: string): boolean {
  if (!scoped.paths?.length) return true;
  let matcher = matchers.get(scoped);
  if (!matcher) {
    matcher = picomatch(scoped.paths, { dot: true });
    matchers.set(scoped, matcher);
  }
  return matcher(path);
}
