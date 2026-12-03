import type { Config } from "./config/schema.ts";
import { verdictFor, blockingFindings } from "./core/verdict.ts";
import {
  MAX_FOCUS,
  RESULT_SCHEMA_VERSION,
  type ChangedFile,
  type ChangeSet,
  type Finding,
  type LlmUsage,
  type Omission,
  type OmissionReason,
  type PipelineProgress,
  type RejectedFinding,
  type ReviewResult,
  type ReviewStatus,
  type RiskyArea,
  type ToolAnnotation,
  type Walkthrough,
} from "./core/models.ts";
import { limiter } from "./core/mapLimit.ts";
import { contextTokenBudget, estimateTokens, diffTokenBudget } from "./context/budget.ts";
import { planChunks, type Chunk } from "./context/chunk.ts";
import { gatherContext, type ContextSource, type ReachedCaller } from "./context/gather.ts";
import { diffAreas, floorBlastRadius, MAX_RISKY_AREAS, riskyAreas, withReach } from "./context/risk.ts";
import { classifyFiles } from "./context/ignore.ts";
import { agentFilesChars, type AgentFile } from "./context/agentFiles.ts";
import { MAX_MANIFEST_CHARS, MAX_REJECTED_CHARS, reviewLensPrompt, reviewSystemPrompt, type ManifestEntry } from "./llm/prompt.ts";
import { reservedBudget, searchBudget } from "./agent/tools.ts";
import { ToolsUnsupportedError, toolsUnsupportedWarning, type GenerateAgentic } from "./llm/agentic.ts";
import { reviewChunkAgentic } from "./llm/agenticReview.ts";
import { errorMessage, failedUsage, modelChain, spentBy, type Generate } from "./llm/providers.ts";
import { reviewChunk, type ChunkReview } from "./llm/review.ts";
import {
  deepDecision,
  lensCovers,
  lensesFor,
  lensModelPurpose,
  lensSpecialists,
  scopedSpecialistPass,
  type Lens,
} from "./llm/lenses.ts";
import { dedupeAcrossLenses } from "./validate/dedupeAcrossLenses.ts";
import { mergeAcrossLenses } from "./validate/lensDedupe.ts";
import { generateWalkthrough, type WalkthroughIssues } from "./llm/walkthrough.ts";
import { capFindings, capPerReviewer, compareFindings, noopKey, validateFindings, validateToolFindings, type DropReason, type TaggedFinding } from "./validate/validator.ts";
import { verifies, verifyFindings } from "./validate/verify.ts";
import { checkClaims } from "./validate/claims.ts";
import { checkPatternRules } from "./rules.ts";
import { requirementGapFindings } from "./core/requirementGaps.ts";
import { lineCounts, storedFiles } from "./diff/stored.ts";

export { MAX_STORED_PATCH_CHARS, MAX_STORED_PATCHES_CHARS } from "./diff/stored.ts";

export interface ReviewDeps {
  generate: Generate;
  now?: () => Date;
  // Passes run concurrently up to this many at once.
  concurrency?: number;
  // Surrounding code for each pass, when review.fileContext is on. Absent
  // means the passes see the diff alone.
  context?: ContextSource;
  // Passes that may call tools, when review.context is agentic. Needs
  // `context` as well, which the tools read through.
  generateAgentic?: GenerateAgentic;
  // Told each time the review moves on, for the dashboard; never awaited.
  onProgress?: (progress: PipelineProgress) => void;
}

export interface RunReviewInput {
  changeSet: ChangeSet;
  config: Config;
  // Carried into the result, e.g. an ignored repository config file.
  warnings?: string[];
  // Linked and candidate issues for the walkthrough, fetched by the caller.
  issues?: WalkthroughIssues;
  // Fingerprints this team dismissed on this change: a match is dropped before
  // it can be reported again. Fetched by the caller (see worker/runJob.ts).
  ignoredFingerprints?: ReadonlySet<string>;
  // Recent repo-wide dismissals, listed in the prompt so the model learns what
  // this team rejects. Fetched by the caller.
  rejectedFindings?: RejectedFinding[];
  // Review only these files of the change, and keep the earlier review's
  // findings on the rest (worker/incremental.ts). Absent means a full review.
  increment?: Increment;
  // Static analyzer results the forge already holds for the head revision,
  // fetched by the caller when review.toolFindings is on.
  toolAnnotations?: ToolAnnotation[];
  // The area to look hardest at, for this run only (ReviewJob.focus). A
  // priority, not a filter: problems elsewhere are still reported.
  focus?: string;
  // Coding-agent instruction files from the base revision, already fitted to
  // review.agentFiles.maxChars (context/agentFiles.ts). Fetched by the caller
  // when review.agentFiles is on; shown to every review pass as guidance.
  agentFiles?: AgentFile[];
}

export interface Increment {
  fromSha: string;
  toSha: string;
  // Paths in the change touched by commits since `fromSha`.
  paths: ReadonlySet<string>;
  // Findings from the review of `fromSha` on files outside `paths`. Those
  // files are the same at both heads, so their lines still hold.
  carried: Finding[];
  // Areas that review reached through callers. This run traces callers
  // from `paths` only, so without them the walkthrough's reach would
  // shrink to whatever the push touched. One can outlive the call that
  // reached it until the next full review, which only keeps the blast
  // radius at medium.
  carriedAreas?: RiskyArea[];
}

// Omissions that mean the change was not fully reviewed. Ignored, binary and
// deleted files were never meant to be.
const INCOMPLETE: ReadonlySet<OmissionReason> = new Set([
  "budget",
  "too_large",
  "patch_unavailable",
  "chunk_failed",
]);

// The title, description, guidance and previously-rejected list are bounded but
// not counted exactly, so they get a generous fixed allowance next to the
// measured system prompt. The last term covers the rejected section (its
// MAX_REJECTED_CHARS at ~4 chars/token) so it cannot crowd out the diff.
export const USER_PROMPT_ALLOWANCE = 3_000 + Math.ceil(MAX_REJECTED_CHARS / 4);
// A multi-pass review also lists the whole change in every pass, capped at
// MAX_MANIFEST_CHARS.
const MANIFEST_ALLOWANCE = Math.ceil(MAX_MANIFEST_CHARS / 4);
// The agentic instructions and the tool definitions, on top of the review's.
const AGENTIC_ALLOWANCE = 2_000;

// Each planned file with only the hunks some pass holds, in diff order: a
// split file's hunks left out for size are not reviewed, so they do not count.
function plannedFiles(chunks: Chunk[]): ChangedFile[] {
  const files = new Map<string, ChangedFile>();
  for (const part of chunks.flatMap((chunk) => chunk.parts)) {
    const seen = files.get(part.file.path);
    files.set(part.file.path, { ...part.file, hunks: [...(seen?.hunks ?? []), ...part.hunks] });
  }
  return [...files.values()];
}

// A tool finding the model also reported: same file and category, with
// overlapping lines, or the very same fingerprint.
function sameProblem(model: Finding, tool: Finding): boolean {
  if (model.fingerprint === tool.fingerprint) return true;
  return (
    model.file === tool.file &&
    model.category === tool.category &&
    model.startLine <= tool.endLine &&
    tool.startLine <= model.endLine
  );
}

// The lens a grouped pass asked for is copied to the finding's reviewer; the
// field itself is not part of a finding.
function withoutLens<T extends { lens?: string | null }>(finding: T): Omit<T, "lens"> {
  const { lens: _lens, ...rest } = finding;
  return rest;
}

// Who an extra pass's finding is filed under: for a specialist pass, the
// member the model named, or its first member when it named none of them (a
// clean reply skips the repair, so the schema's any-specialist enum lets an
// outsider through); for a custom reviewer, the reviewer. The lens is not
// part of the fingerprint, so a wrong guess only mislabels the finding.
function reviewerOf(finding: { lens?: string | null }, lens: Lens): string {
  const members: string[] = lensSpecialists(lens);
  return finding.lens && members.includes(finding.lens) ? finding.lens : (members[0] ?? lens.id);
}

// One review, start to finish, with no I/O but the model calls. Every failure
// below the top is recorded in the result rather than thrown: a failed pass
// makes the review partial, a failed walkthrough is a warning.
export async function runReview(input: RunReviewInput, deps: ReviewDeps): Promise<ReviewResult> {
  const now = deps.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const { changeSet, config } = input;
  const errors: string[] = [];
  const warnings = [...(input.warnings ?? [])];
  const usage: LlmUsage[] = [];
  const report = deps.onProgress ?? (() => undefined);
  report({ stage: "planning" });

  const { reviewable, omissions: classified } = classifyFiles(changeSet.files, config.ignorePaths);
  // An incremental review plans passes over the files changed since the last
  // review only. The rest were reviewed then and are not omissions; the
  // walkthrough and manifest still describe the whole change.
  const { increment } = input;
  const scoped = increment ? reviewable.filter((file) => increment.paths.has(file.path)) : reviewable;
  const agentic = config.review.context === "agentic" && !!deps.generateAgentic && !!deps.context;
  if (config.review.context === "agentic" && !agentic) {
    warnings.push("Agentic context needs a code source and a tool-capable model call; passes used static context");
  }
  // What the diff alone shows. Found by pattern, without a model, so it is
  // ready before planning; the walkthrough weighs it and callers traced
  // below are added after.
  const diffRisks = riskyAreas(reviewable);
  // An auto deep review decides on what this run's passes actually see, so a
  // file left out for size cannot buy seven specialist passes over the docs
  // that were planned, and an incremental push touching only docs is not
  // reviewed deep because an earlier push touched auth. Planning needs the
  // lens prompts and the lenses need that decision, so auto first plans for
  // the deep lenses (only the longest specialist instruction more), and a
  // decision against plans again for the general lens alone, so overhead for
  // passes that never run cannot cost a hunk. Areas reached through callers
  // are found only after planning, so they cannot switch it on: a miss is a
  // standard review.
  const auto = config.review.deep.enabled === "auto";
  const planLenses = lensesFor(config, auto || config.review.deep.enabled === true);
  // Every lens reviews the same planned chunks, so context is gathered once
  // and each chunk fits the longest lens prompt.
  // An agentic pass's conversation grows by what its tools return, so that
  // much of the window is kept free of diff.
  const planFor = (forLenses: Lens[]) => {
    let overhead =
      estimateTokens(reviewSystemPrompt(config)) +
      Math.max(...forLenses.map((lens) => estimateTokens(reviewLensPrompt(config, lens)))) +
      USER_PROMPT_ALLOWANCE +
      // Only a review asked for a focus sends that section, so only it pays.
      (input.focus ? Math.ceil(MAX_FOCUS / 4) : 0) +
      // Measured, not allowed for: the loader already fitted them, and the
      // lead-in is covered by the user prompt allowance.
      (input.agentFiles?.length ? Math.ceil(agentFilesChars(input.agentFiles) / 4) : 0) +
      (agentic ? AGENTIC_ALLOWANCE + config.review.agent.maxToolTokens : 0);
    let plan = planChunks(scoped, diffTokenBudget(config, overhead), config.review.maxChunks);
    // Only a change that needs several passes gets the manifest, so only then
    // is it paid for, and a single-pass review is planned exactly as before.
    // Should the smaller budget ever leave one pass, the prompt simply omits
    // the list.
    const multiPass = plan.chunks.length > 1;
    if (multiPass) {
      overhead += MANIFEST_ALLOWANCE;
      plan = planChunks(scoped, diffTokenBudget(config, overhead), config.review.maxChunks);
    }
    return { overhead, plan, multiPass };
  };
  let { overhead, plan, multiPass } = planFor(planLenses);
  // Uncapped: the decision filters by kind, so a cap could hide the one area
  // it runs for behind others listed first.
  let deep = deepDecision(config, diffAreas(plannedFiles(plan.chunks)));
  const lenses = auto ? lensesFor(config, deep.run) : planLenses;
  if (auto && !deep.run) {
    ({ overhead, plan, multiPass } = planFor(lenses));
    // Decided again on the larger plan only to report it, never to turn the
    // specialists on: a risky hunk that fits only without their overhead would
    // be left out of the very passes it turned on, so it gets a standard
    // review. The result still names it, rather than claim no risk was
    // reviewed.
    const late = deepDecision(config, diffAreas(plannedFiles(plan.chunks)));
    if (late.auto?.matched.length) {
      deep = { run: false, auto: late.auto };
      warnings.push(
        "Deep review was skipped: selected risky code fits a pass only without the specialists' longer prompts, so it had a standard review",
      );
    }
  }
  const omissions: Omission[] = [...classified, ...plan.omissions];

  // The walkthrough runs alongside, so it is a stage only while the review
  // is left waiting for it.
  const wantsWalkthrough = config.output.walkthrough && reviewable.length > 0;
  let walkthroughSettled = !wantsWalkthrough;
  const walkthroughTask: Promise<Walkthrough | undefined> = wantsWalkthrough
    ? generateWalkthrough(deps.generate, changeSet, reviewable, config, input.issues, diffRisks)
        .then(
          ({ walkthrough, usage: callUsage, failedUsage: failed }) => {
            usage.push(...failed, callUsage);
            return walkthrough;
          },
          (err: unknown) => {
            // A failed walkthrough still spent what its models billed.
            usage.push(...failedUsage(spentBy(err), "walkthrough"));
            warnings.push(`Walkthrough failed: ${errorMessage(err)}`);
            return undefined;
          },
        )
        .finally(() => {
          walkthroughSettled = true;
        })
    : Promise.resolve(undefined);
  const awaitWalkthrough = () => {
    if (!walkthroughSettled) report({ stage: "walkthrough" });
    return walkthroughTask;
  };

  // Gathered after planning, into whatever budget each pass has left, so it
  // can never cost the diff a hunk.
  let chunks: Chunk[] = plan.chunks;
  let reach: ReachedCaller[] = [];
  if (config.review.fileContext && deps.context && chunks.length > 0) {
    report({ stage: "context" });
    try {
      const gathered = await gatherContext({
        chunks,
        changeSet,
        source: deps.context,
        budgetFor: (chunk) => contextTokenBudget(config, overhead, chunk.tokens),
        concurrency: deps.concurrency ?? 3,
        depth: config.review.impactDepth,
      });
      chunks = chunks.map((chunk, index) => ({ ...chunk, context: gathered.contexts[index] ?? "" }));
      reach = gathered.reach;
      warnings.push(...gathered.warnings);
    } catch (err) {
      warnings.push(`Review context failed, the diff was reviewed without it: ${errorMessage(err)}`);
    }
  }

  // Several passes wait for the walkthrough (started above, alongside context
  // gathering) so each can be told what the files it cannot see do. A failed
  // walkthrough still leaves the file list.
  let manifest: ManifestEntry[] | undefined;
  if (multiPass) {
    const summaries = new Map(((await awaitWalkthrough())?.fileSummaries ?? []).map((entry) => [entry.path, entry.summary]));
    const paths = new Set(reviewable.map((file) => file.path));
    manifest = lineCounts(changeSet.files)
      .filter((file) => paths.has(file.path))
      .map((file) => {
        const summary = summaries.get(file.path);
        return summary ? { ...file, summary } : file;
      });
  }

  const raw: TaggedFinding[] = [];
  let failedPasses = 0;
  // Shared by every pass: GitHub rate-limits code search per token.
  const searches = searchBudget(config.review.agent.maxSearches);
  // A deep review's specialists and the custom reviewers outnumber the
  // general passes, so without a reserve they could spend every search before
  // a general pass needs one.
  const specialistSearches = reservedBudget(searches, Math.ceil(config.review.agent.maxSearches / 2));
  type PassOutcome =
    | { chunk: Chunk; lens: Lens; review: ChunkReview; error?: undefined; spent?: undefined }
    | { chunk: Chunk; lens: Lens; review?: undefined; error: string; spent: LlmUsage[] };
  const reviewPass = async (chunk: Chunk, lens: Lens, cachePrefix: boolean): Promise<PassOutcome> => {
    const review = () =>
      reviewChunk(
        deps.generate,
        changeSet,
        chunk,
        chunks.length,
        config,
        input.rejectedFindings,
        manifest,
        input.focus,
        lens,
        input.agentFiles,
        { cachePrefix, lensField },
      );
    if (!agentic) return { chunk, lens, review: await review() };
    try {
      const { toolContext, ...result } = await reviewChunkAgentic(
        deps.generateAgentic!,
        changeSet,
        chunk,
        chunks.length,
        config,
        { source: deps.context!, searches: lens.kind === "general" ? searches : specialistSearches },
        input.rejectedFindings,
        manifest,
        input.focus,
        lens,
        input.agentFiles,
        { lensField },
      );
      return { chunk: toolContext ? { ...chunk, toolContext } : chunk, lens, review: result };
    } catch (err) {
      if (!(err instanceof ToolsUnsupportedError)) throw err;
      // Without tools the pass is still worth a static review.
      const fallback = await review();
      const refused = failedUsage(err.spent, "review", chunk.index);
      return {
        chunk,
        lens,
        review: {
          ...fallback,
          failedUsage: [...refused, ...fallback.failedUsage],
          warnings: [toolsUnsupportedWarning(err.model), ...fallback.warnings],
        },
      };
    }
  };
  // The general passes go first, so a deep review covers the change as soon
  // as a plain one would before the specialists add to it.
  // A custom reviewer only reviews the passes holding a file it covers, so one
  // scoped to a folder the change does not touch costs nothing.
  // With review.deep.scope "relevant", a specialist also skips a chunk that
  // cannot hold its kind of defect, and a group keeps only the members that
  // apply. Skipped ones are listed in the result, so a smaller review says why.
  const scopeSpecialists = config.review.deep.scope === "relevant";
  const reviewedFileCount = new Set(chunks.flatMap((chunk) => chunk.parts.map((part) => part.file.path))).size;
  const skippedPasses: { chunk: number; lens: string }[] = [];
  const passes = lenses.flatMap((lens) =>
    chunks.flatMap((chunk) => {
      const paths = chunk.parts.map((part) => part.file.path);
      if (!paths.some((path) => lensCovers(lens, path))) return [];
      if (!scopeSpecialists || lens.kind !== "specialist") return [{ chunk, lens }];
      const pass = scopedSpecialistPass(lens, paths, reviewedFileCount);
      const kept = pass ? lensSpecialists(pass) : [];
      for (const id of lensSpecialists(lens)) {
        if (!kept.includes(id)) skippedPasses.push({ chunk: chunk.index, lens: id });
      }
      return pass ? [{ chunk, lens: pass }] : [];
    }),
  );
  // With any grouped specialist pass planned, every pass asks for the lens
  // field, so the schema in the system prompt (and with it the prefix the
  // passes over a chunk share in the cache) is the same for all of them. A
  // review without one keeps the plain schema.
  const lensField = passes.some(({ lens }) => lens.members !== undefined);
  let passesDone = 0;
  // With nothing planned there are no passes to count.
  const reportPasses = () => {
    if (passes.length > 0) report({ stage: "reviewing", passes: { done: passesDone, total: passes.length } });
  };
  reportPasses();
  const limit = limiter(deps.concurrency ?? 3);
  // A prefix is cached per model, so passes share it only with passes over
  // the same chunk on the same model (llm.specialistModel can differ).
  const cacheGroup = ({ chunk, lens }: { chunk: Chunk; lens: Lens }) =>
    `${chunk.index}:${modelChain(config.llm, lensModelPurpose(lens))[0]}`;
  const passesPerGroup = new Map<string, number>();
  for (const pass of passes) passesPerGroup.set(cacheGroup(pass), (passesPerGroup.get(cacheGroup(pass)) ?? 0) + 1);
  const runPass = ({ chunk, lens }: { chunk: Chunk; lens: Lens }): Promise<PassOutcome> =>
    limit(async () => {
      try {
        return await reviewPass(chunk, lens, (passesPerGroup.get(cacheGroup({ chunk, lens })) ?? 0) > 1);
      } catch (err) {
        return { chunk, lens, error: errorMessage(err), spent: failedUsage(spentBy(err), "review", chunk.index) };
      } finally {
        passesDone += 1;
        reportPasses();
      }
    });
  // Every lens over a chunk sends the same prefix (system prompt, diff,
  // context; the lens part comes last), so the chunk's general pass runs
  // first and warms the provider's prompt cache, then its other lenses run
  // together and read the prefix from it. Passes started together would each
  // miss. All general passes are queued before any other lens, so they still
  // go first; a chunk's other lenses join the queue once its general pass has
  // settled, failed or not (runPass never rejects). A lens on another model
  // (llm.specialistModel) cannot read the general pass's cache, so the first
  // pass on that model warms it for the rest, still after the general pass.
  const generalFor = new Map<number, Promise<PassOutcome>>();
  const warmers = new Map<string, Promise<PassOutcome>>();
  for (const pass of passes) {
    if (pass.lens.kind !== "general") continue;
    const run = runPass(pass);
    generalFor.set(pass.chunk.index, run);
    warmers.set(cacheGroup(pass), run);
  }
  const outcomes = await Promise.all(
    passes.map((pass) => {
      if (pass.lens.kind === "general") return generalFor.get(pass.chunk.index)!;
      const group = cacheGroup(pass);
      const warm = warmers.get(group);
      if (warm) return warm.then(() => runPass(pass));
      const general = generalFor.get(pass.chunk.index);
      const run = general ? general.then(() => runPass(pass)) : runPass(pass);
      warmers.set(group, run);
      return run;
    }),
  );
  // A specialist's or custom reviewer's calls are tagged so their cost can be
  // told apart.
  const tagLens = (lens: Lens, entries: LlmUsage[]): LlmUsage[] =>
    lens.kind === "general" ? entries : entries.map((entry) => ({ ...entry, lens: lens.id }));
  // The general pass alone decides coverage, so what a specialist found in a
  // pass whose general pass failed is dropped with it. This is per pass, not
  // per file: a file split across passes keeps what was found where its
  // general pass succeeded, as its general findings are. The specialist's
  // calls were still paid for, so the loss is said rather than silent.
  const failedGeneral = new Set(
    outcomes.filter((outcome) => !outcome.review && outcome.lens.kind === "general").map((outcome) => outcome.chunk.index),
  );
  let orphaned = 0;
  let orphanedCustom = 0;
  for (const outcome of outcomes) {
    // Specialists and custom reviewers alike: extra passes over chunks the
    // general pass covers.
    const extraPass = outcome.lens.kind !== "general";
    if (outcome.review && extraPass && failedGeneral.has(outcome.chunk.index)) {
      if (outcome.lens.kind === "custom") orphanedCustom += outcome.review.findings.length;
      else orphaned += outcome.review.findings.length;
      usage.push(...tagLens(outcome.lens, [...outcome.review.failedUsage, outcome.review.usage]));
      warnings.push(...outcome.review.warnings);
      continue;
    }
    if (outcome.review) {
      const { model } = outcome.review.usage;
      // An extra pass was not given the team rules, so a rule it names is not
      // one it was checking; the general pass reports rule violations.
      raw.push(
        ...outcome.review.findings.map((finding) =>
          // A grouped specialist pass names the member that found each one.
          extraPass
            ? { ...withoutLens(finding), ruleId: null, model, reviewer: reviewerOf(finding, outcome.lens) }
            : { ...withoutLens(finding), model },
        ),
      );
      usage.push(...tagLens(outcome.lens, [...outcome.review.failedUsage, outcome.review.usage]));
      warnings.push(...outcome.review.warnings);
      continue;
    }
    usage.push(...tagLens(outcome.lens, outcome.spent));
    // The general pass alone decides coverage: a failed specialist leaves the
    // change reviewed, only less deeply.
    if (extraPass) {
      warnings.push(
        outcome.lens.kind === "custom"
          ? `Custom reviewer ${outcome.lens.name ?? outcome.lens.id} on pass ${outcome.chunk.index} failed: ${outcome.error}`
          : `Deep review pass ${outcome.lens.id} on pass ${outcome.chunk.index} failed: ${outcome.error}`,
      );
      continue;
    }
    failedPasses += 1;
    errors.push(`Review pass ${outcome.chunk.index} failed: ${outcome.error}`);
    for (const part of outcome.chunk.parts) {
      omissions.push({ path: part.file.path, reason: "chunk_failed", detail: `pass ${outcome.chunk.index}` });
    }
  }
  const generated = await awaitWalkthrough();
  // The floor is applied here rather than left to the model, so a removed
  // auth check or a route the change reaches is never reported as small.
  // The areas themselves are part of the blast radius, so its setting keeps
  // them out of the stored result, where the dashboard would show them.
  const risks = generated ? withReach([...diffRisks, ...(increment?.carriedAreas ?? [])], reach) : [];
  const walkthrough: Walkthrough | undefined = generated && {
    ...generated,
    ...(risks.length
      ? {
          ...(config.output.walkthroughBlastRadius !== false ? { riskyAreas: risks } : {}),
          blastRadius: floorBlastRadius(generated.blastRadius, risks),
        }
      : {}),
  };

  // Files only count as reviewed if a pass that included them succeeded and
  // none of their hunks were left out.
  const incomplete = new Set(omissions.filter((o) => INCOMPLETE.has(o.reason)).map((o) => o.path));
  const general = outcomes.filter((outcome) => outcome.review && outcome.lens.kind === "general");
  const succeeded = general.flatMap((outcome) => outcome.chunk.parts);
  const reviewedFiles = [...new Set(succeeded.map((part) => part.file.path))].filter((path) => !incomplete.has(path));
  if (orphaned > 0) {
    warnings.push(`${orphaned} deep review finding${orphaned === 1 ? " was" : "s were"} dropped with files whose review pass failed`);
  }
  if (orphanedCustom > 0) {
    warnings.push(
      `${orphanedCustom} custom reviewer finding${orphanedCustom === 1 ? " was" : "s were"} dropped with files whose review pass failed`,
    );
  }
  // Uncapped: claim checks may drop findings, and the cap then takes the next
  // ones in line rather than leaving their slots empty.
  const validation = validateFindings(
    raw,
    changeSet,
    scoped.filter((file) => succeeded.some((part) => part.file === file)),
    config,
    input.ignoredFingerprints,
    { cap: false },
  );
  // Claims first: a lookup is cheaper than the verifier's model call, and a
  // finding the repository contradicts is not worth one. Without a source
  // (tests, an eval case without an after/ tree) there is nothing to check.
  // A failed check keeps every finding, as a failed lookup within it does.
  // Specialists may describe a problem the general pass also found in other
  // words; exact repeats were already merged by fingerprint. Rewordings whose
  // titles still match are merged here, without a model call.
  const lensed = mergeAcrossLenses(validation.findings, config, validation.passes);
  if (lensed.merged > 0) validation.dropped.duplicate = (validation.dropped.duplicate ?? 0) + lensed.merged;
  let claims: { findings: Finding[]; dropped: Partial<Record<DropReason, number>> } = { findings: lensed.findings, dropped: {} };
  const checking = config.review.checkClaims && deps.context !== undefined;
  // The duplicate check below reports no stage of its own: the worker's step
  // list (checksFindings) must match what is reported here.
  if (checking || verifies(config)) report({ stage: "verifying" });
  if (checking) {
    try {
      claims = await checkClaims({ findings: lensed.findings, changeSet, source: deps.context!, searches });
    } catch (err) {
      warnings.push(`Claim checks failed, the findings were kept: ${errorMessage(err)}`);
    }
  }
  // The rewordings titles cannot match go to the model: after the claim
  // checks, so a contradicted finding costs no call, and before the caps and
  // the verifier, so a repeat takes no slot and is not verified twice.
  const deduped = await dedupeAcrossLenses({
    findings: claims.findings,
    contributors: lensed.contributors,
    generate: deps.generate,
    config,
    concurrency: deps.concurrency ?? 3,
    maxFindings: config.review.maxFindings,
  });
  if (deduped.merged > 0) validation.dropped.duplicate = (validation.dropped.duplicate ?? 0) + deduped.merged;
  usage.push(...deduped.usage);
  warnings.push(...deduped.warnings);
  const perReviewer = capPerReviewer(deduped.findings, config, deduped.contributors);
  const limited = capFindings(perReviewer.findings, config.review.maxFindings);
  const cappedCount = perReviewer.overLimit + limited.overLimit;
  if (cappedCount > 0) validation.dropped.over_limit = cappedCount;
  // After validation, so only findings that would be published are checked,
  // and before the verdict, so a refuted blocker cannot fail the status.
  const verified = await verifyFindings({
    findings: limited.findings,
    changeSet,
    chunks: general.map((outcome) => outcome.chunk),
    config,
    generate: deps.generate,
    concurrency: deps.concurrency ?? 3,
    ignoredFingerprints: input.ignoredFingerprints,
  });
  usage.push(...verified.usage);
  warnings.push(...verified.warnings);
  // Carried findings join after validation and verification: they passed both
  // when first reported, and only a dismissal since then removes them. A file
  // ignored since then drops its findings too, as a full review would (the
  // worker reviews in full when ignore_paths changes, this keeps it true here).
  // Tool findings skip verification (the analyzer is the evidence) and need
  // no successful pass, only a file in scope. Where the model reported the
  // same problem, its finding is kept: it explains more and may suggest a fix.
  const tools = config.review.toolFindings
    ? validateToolFindings(input.toolAnnotations ?? [], changeSet, scoped, config, input.ignoredFingerprints)
    : undefined;
  const toolFindings = (tools?.findings ?? []).filter(
    (finding) => !verified.findings.some((model) => sameProblem(model, finding)),
  );
  const toolDuplicates = (tools?.findings.length ?? 0) - toolFindings.length;
  // Pattern rules, like tool findings, skip verification (the match is the
  // evidence) and need only a file in scope, not a successful pass.
  // Files only the repository file or trigger ignores still get the
  // dashboard's pattern rules (ruleGuard); the model never saw them.
  const guardReviewable = config.ruleGuard ? classifyFiles(changeSet.files, config.ruleGuard.ignorePaths).reviewable : [];
  const reviewablePaths = new Set(reviewable.map((file) => file.path));
  const guardedPaths = new Set(guardReviewable.map((file) => file.path).filter((path) => !reviewablePaths.has(path)));
  const guardedOnly = guardReviewable.filter((file) => guardedPaths.has(file.path) && (!increment || increment.paths.has(file.path)));
  const patternRules = checkPatternRules(scoped, changeSet, config, input.ignoredFingerprints, guardedOnly);
  // Missing requirements of linked issues, from the walkthrough. Recomputed
  // every run (an incremental one too), so they are never carried over.
  const gaps = requirementGapFindings(walkthrough, changeSet, config, input.ignoredFingerprints);
  const reviewed = [...verified.findings, ...toolFindings, ...patternRules.findings, ...gaps.findings].sort(compareFindings);
  // The cap covers model, tool and rule findings together; the model's own
  // were already capped after the claim checks.
  const overLimit = Math.max(0, reviewed.length - config.review.maxFindings);
  const fresh = new Set(reviewed.map((finding) => finding.fingerprint));
  const carried = (increment?.carried ?? []).filter(
    (finding) =>
      finding.kind !== "requirement_gap" &&
      !increment?.paths.has(finding.file) &&
      (reviewablePaths.has(finding.file) || (finding.source === "rule" && guardedPaths.has(finding.file))) &&
      !fresh.has(finding.fingerprint) &&
      !input.ignoredFingerprints?.has(finding.fingerprint),
  );
  const capped = overLimit > 0 ? reviewed.slice(0, config.review.maxFindings) : reviewed;
  const findings = carried.length ? [...capped, ...carried].sort(compareFindings) : capped;
  // Counted on what is published: a no-op on a finding later dropped as a
  // duplicate, dismissed, refuted or over the cap wasted no "apply" button.
  // A merged twin may have given it a real suggestion back.
  const noopSuggestions = capped.filter(
    (finding) => finding.suggestion === undefined && validation.noopStripped.has(noopKey(finding)),
  ).length;
  const dropped: Partial<Record<DropReason, number>> = { ...validation.dropped };
  const extra: [DropReason, number][] = [
    ...(Object.entries(claims.dropped) as [DropReason, number][]),
    ...(Object.entries(verified.dropped) as [DropReason, number][]),
    ...(Object.entries(tools?.dropped ?? {}) as [DropReason, number][]),
    ...(Object.entries(patternRules.dropped) as [DropReason, number][]),
    ...(Object.entries(gaps.dropped) as [DropReason, number][]),
    ["duplicate", toolDuplicates],
    ["over_limit", overLimit],
  ];
  for (const [reason, count] of extra) {
    if (count > 0) dropped[reason] = (dropped[reason] ?? 0) + count;
  }

  let status: ReviewStatus = "completed";
  if (plan.chunks.length > 0 && failedPasses === plan.chunks.length) status = "failed";
  else if (omissions.some((omission) => INCOMPLETE.has(omission.reason))) status = "partial";

  const blockOn = config.review.blockOn;
  return {
    schemaVersion: RESULT_SCHEMA_VERSION,
    status,
    errors,
    // Passes and checks repeat the same note (one per call), so each is listed once.
    warnings: [...new Set(warnings)],
    change: {
      ...changeSet.forgeRef,
      title: changeSet.title,
      ...(changeSet.baseRef ? { baseRef: changeSet.baseRef } : {}),
      ...(changeSet.headRef ? { headRef: changeSet.headRef } : {}),
      isDraft: changeSet.isDraft,
    },
    files: storedFiles(changeSet.files),
    findings,
    ...(walkthrough ? { walkthrough } : {}),
    ...(input.focus ? { focus: input.focus } : {}),
    ...(input.agentFiles?.length ? { agentFiles: input.agentFiles.map((file) => file.path) } : {}),
    ...(skippedPasses.length ? { skippedPasses } : {}),
    ...(deep.auto ? { deepAuto: { ran: deep.run, matched: deep.auto.matched.slice(0, MAX_RISKY_AREAS) } } : {}),
    ...(increment
      ? {
          incremental: {
            fromSha: increment.fromSha,
            toSha: increment.toSha,
            files: scoped.map((file) => file.path),
            carried: carried.length,
          },
        }
      : {}),
    coverage: { reviewedFiles, omissions, passes: plan.chunks.length },
    validation: { dropped, demoted: validation.demoted + verified.demoted, noopSuggestions },
    usage,
    verdict: {
      verdict: verdictFor(status, findings, blockOn, config.review.toolFindingsBlock),
      blockOn,
      blocking: blockingFindings(findings, blockOn, config.review.toolFindingsBlock).map((finding) => finding.fingerprint),
    },
    startedAt,
    finishedAt: now().toISOString(),
  };
}
