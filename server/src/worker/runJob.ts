import { env } from "../config/env.ts";
import type { ForgeConnection, IgnoreReason, ReviewJob } from "../generated/prisma/client.ts";
import { prisma } from "../lib/prisma.ts";
import { BURST_PAUSED_REASON, skipReason, walkthroughEnabled } from "../review/config/filters.ts";
import { loadDashboardConfigs, loadReviewConfig } from "../review/config/load.ts";
import { loadAgentFiles, type AgentFile } from "../review/context/agentFiles.ts";
import { customReviewerSchema, type Config } from "../review/config/schema.ts";
import type { ChangeSet, RejectedFinding, ToolAnnotation } from "../review/core/models.ts";
import { priceUsage } from "../review/core/pricing/pricing.ts";
import type { ContextSource } from "../review/context/gather.ts";
import { cacheKey, cached, forgeCache, type ForgeCache } from "../review/forge/cache.ts";
import { ForgeError } from "../review/forge/http.ts";
import type { ChangeHead, CommitStatus, ForgeAdapter, ForgePublisher } from "../review/forge/types.ts";
import { searchTerms } from "../review/forge/issues.ts";
import {
  abortableGenerate,
  createGenerate,
  modelChain,
  type ApiKeys,
  type Endpoint,
  type Generate,
  type GenerateOptions,
  type ProviderBaseUrls,
} from "../review/llm/providers.ts";
import {
  abortableGenerateAgentic,
  createGenerateAgentic,
  type GenerateAgentic,
} from "../review/llm/agentic.ts";
import type { WalkthroughIssues } from "../review/llm/walkthrough.ts";
import { runReview } from "../review/pipeline.ts";
import { verifies } from "../review/validate/verify.ts";
import { publishes, publishReview, resolvesThreads, type Publication } from "../review/publish/publisher.ts";
import { pendingStatus } from "../review/publish/status.ts";
import { summarize } from "../review/render/json.ts";
import { cancelledMarkdown, progressMarkdown } from "../review/render/progress.ts";
import { recordChangeStateQuietly } from "../services/backlog.ts";
import { adapterForConnection, type Forge } from "../services/forge.ts";
import {
  CREDENTIALS_REJECTED_REASON,
  credentialsRefused,
  isCredentialRejection,
  recordCredentials,
} from "../services/providers/credentials.ts";
import { llmCredentialsFor } from "../services/llm.ts";
import { auditedGenerate, auditedGenerateAgentic, auditedProbe, type AuditContext } from "../services/llmAudit.ts";
import { guardModels, policyFor, type EffectivePolicy } from "../services/privacyPolicy.ts";
import type { Resolve } from "../lib/hostSafety.ts";
import { priceOverridesFor } from "../services/modelPrices.ts";
import { probeModel } from "../services/llmProbe.ts";
import { withdrawStaleApproval } from "./staleApproval.ts";
import { prepareCapabilities, type Probe } from "./capabilities.ts";
import { CLOSE_CHECK_INTERVAL_MS, watchForClose } from "./closeWatch.ts";
import { resolveLlm, type LlmCredentials } from "./llmEndpoint.ts";
import { pushBurst } from "./burst.ts";
import { incrementFor } from "./incremental.ts";
import { holdChangeLock, type HeldLock } from "../lib/changeLock.ts";
import { progressRecorder, reviewSteps, type ProgressRecorder, type WriteProgress } from "./progress.ts";
import {
  ACCESS_LOST_REASON,
  claimState,
  CLOSED_REASON,
  complete,
  DISABLED_REASON,
  NO_REPOSITORY_REASON,
  recordTitle,
} from "./queue.ts";
import { findingLifecycle, findingTransitions, KNOWN_FINDING, syncFindings, threadOperations, type ThreadOutcome } from "./syncFindings.ts";

// How many recent dismissals to feed into the review prompt; bounded so a noisy
// repository cannot grow the prompt without limit.
const MAX_REJECTED_FINDINGS = 20;
// Earlier requirement gaps listed to the walkthrough so it keeps their
// wording: enough for a few linked issues' worth (8 requirements each).
const MAX_KNOWN_GAPS = 24;

export interface RunJobDeps {
  adapterFor: (connection: ForgeConnection) => Forge;
  // Whether the forge refuses the connection's credentials outright.
  credentialsRefused?: (connection: ForgeConnection) => Promise<boolean>;
  generateFor: (keys: ApiKeys, endpoint?: Endpoint, baseUrls?: ProviderBaseUrls, options?: GenerateOptions) => Generate;
  credentialsFor: (workspaceId: string) => Promise<LlmCredentials>;
  // Model calls for agentic passes (review.context: agentic).
  generateAgenticFor?: (
    keys: ApiKeys,
    endpoint?: Endpoint,
    baseUrls?: ProviderBaseUrls,
    options?: GenerateOptions,
  ) => GenerateAgentic;
  // Checks what a model supports the first time a review needs to know.
  probe?: Probe;
  // Absent means every read goes to the forge, as with review.disableCache.
  cache?: ForgeCache;
  closeCheckIntervalMs?: number;
  // The workspace's effective privacy policy, and the DNS lookup local-only
  // mode checks hosts with.
  policyFor?: (workspaceId: string) => Promise<EffectivePolicy>;
  resolveHost?: Resolve;
  // Where the dashboard's progress is written; absent means the job row.
  recordProgress?: WriteProgress;
  // How long to wait, one entry per retry, for the forge to diff a push it
  // already shows (GitLab, ChangeSet.liveHeadSha); absent means no waiting.
  diffWaitMs?: number[];
  // How long a run may hold the approval lock; defaults to APPROVAL_LOCK_MS.
  approvalLockMs?: number;
}

// Bounds how long a run holds the change's approval lock (the approval write
// and storing the job); past it the lock is let go rather than block webhooks.
const APPROVAL_LOCK_MS = 120_000;
// A skipped run's withdrawal waits this long for the lock (a run storing its
// approval, or a retarget webhook), then gives up: whoever holds it is
// deciding the approval right then.
const SKIP_APPROVAL_LOCK_WAIT_MS = 30_000;
const SKIP_APPROVAL_LOCK_MS = 60_000;

const LOCK_LOST_REASON = "The change moved while the approval was being given, after the approval lock ran out";

// An approval this run gave (or found standing) while it may no longer have
// held the approval lock: kept only when the forge still shows the diff it
// reviewed, otherwise withdrawn, and the publication updated to say so.
async function recheckApproval(
  forge: Pick<ForgeAdapter, "getChangeHead"> & Pick<ForgePublisher, "setApproval">,
  project: string,
  number: number,
  changeSet: ChangeSet,
  publication: Publication,
): Promise<void> {
  const approval = publication.approval;
  if (approval?.action !== "approve" || (approval.state !== "approved" && approval.state !== "unchanged")) return;
  const head = await forge.getChangeHead(project, number).catch(() => undefined);
  if (head && head.liveHeadSha === undefined && stillAsSeen(head, changeSet)) return;
  try {
    const outcome = await forge.setApproval(changeSet.forgeRef, {
      action: "withdraw",
      approvalsOnly: true,
      body: "Sentryward withdrew this approval: the change moved while it was being given. Rerun the review to decide on an approval.",
    });
    publication.approval = { action: "withdraw", state: outcome.state, reasons: [LOCK_LOST_REASON] };
  } catch (err) {
    console.error(`[worker] could not withdraw an approval given after its lock ran out`, err);
    publication.approval = { action: "withdraw", state: "failed", reasons: [LOCK_LOST_REASON] };
    publication.errors.push("Approval failed: the approval could not be checked again after its lock ran out");
  }
}

// Whether the forge still shows the change as `changeSet` saw it: the same
// source head (the live one, when GitLab has not diffed it yet), base commit,
// target branch and, on GitLab, diff start sha.
function stillAsSeen(head: ChangeHead, changeSet: ChangeSet): boolean {
  return (
    (head.liveHeadSha ?? head.headSha) === (changeSet.liveHeadSha ?? changeSet.forgeRef.headSha) &&
    head.baseSha === changeSet.forgeRef.baseSha &&
    head.baseRef === changeSet.baseRef &&
    (head.startSha === undefined || head.startSha === changeSet.forgeRef.startSha)
  );
}

const defaultDeps: RunJobDeps = {
  adapterFor: adapterForConnection,
  credentialsRefused,
  generateFor: createGenerate,
  credentialsFor: llmCredentialsFor,
  cache: forgeCache,
  diffWaitMs: [2000, 5000, 10000],
};

// Pure trigger decisions, kept with the skip filters so the API's trigger
// check (POST /api/config/triggers/check) runs the same code as the worker.
export { skipReason, walkthroughEnabled };

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Issues for the walkthrough, best effort: a tracker the token cannot read
// (or one that is turned off) costs a warning, never the review.
async function walkthroughIssues(
  forge: Forge,
  changeSet: ChangeSet,
  config: Config,
  warnings: string[],
  change: { repositoryId: string; number: number },
): Promise<WalkthroughIssues> {
  const issues: WalkthroughIssues = {};
  if (config.output.assessLinkedIssues) {
    const [linked, known] = await Promise.all([
      forge.getLinkedIssues(changeSet).catch((err: unknown) => {
        warnings.push(`Linked issues could not be read: ${message(err)}`);
        return undefined;
      }),
      // Every state: a resolved gap that comes back, or a dismissed one the
      // model words afresh, must keep its fingerprint too.
      prisma.finding.findMany({
        where: { ...change, kind: "requirement_gap" },
        orderBy: { lastSeenAt: "desc" },
        take: MAX_KNOWN_GAPS,
        select: { title: true },
      }),
    ]);
    issues.linked = linked;
    if (known.length) issues.knownGaps = known.map((row) => row.title);
  }
  if (config.output.relatedIssues) {
    const terms = searchTerms(changeSet.title);
    const linked = new Set((issues.linked ?? []).map((issue) => issue.ref));
    const found = terms.length
      ? await forge.searchIssues(changeSet.forgeRef.project, terms).catch((err: unknown) => {
          warnings.push(`Related issues could not be searched: ${message(err)}`);
          return undefined;
        })
      : [];
    issues.candidates = found?.filter((issue) => !linked.has(issue.ref));
  }
  return issues;
}

// Static analyzer results, best effort like the issues above: a forge that
// will not show them (most often a GitHub App without the Checks permission)
// costs a warning, and the review goes on with the model's findings alone.
async function toolAnnotations(forge: Forge, changeSet: ChangeSet, warnings: string[]): Promise<ToolAnnotation[] | undefined> {
  try {
    const results = await forge.getToolAnnotations(changeSet.forgeRef);
    warnings.push(...results.warnings);
    return results.annotations;
  } catch (err) {
    const denied = err instanceof ForgeError && (err.status === 403 || err.status === 404);
    warnings.push(
      denied && changeSet.forgeRef.provider === "github"
        ? "Static analysis results could not be read; the GitHub App needs the Checks (read) permission"
        : `Static analysis results could not be read: ${message(err)}`,
    );
    return undefined;
  }
}

function connectionRefused(connection: ForgeConnection, deps: RunJobDeps): Promise<boolean> {
  return (deps.credentialsRefused ?? credentialsRefused)(connection);
}

export const TRIAL_WARNING = "Trial run: nothing was posted to the change, and its findings are not tracked";

// A trial runs the change's resolved config with its custom reviewers replaced
// by the draft, on even if the draft is switched off: the result shows what the
// draft alone finds, and nothing is spent on the saved reviewers. The general
// pass, and the deep review's specialists when it is on, still run, since the
// draft's findings are judged beside them. The draft was validated on its own
// when the trial was queued.
export function withTrialReviewer(config: Config, job: Pick<ReviewJob, "trial" | "trialReviewer">): Config {
  if (!job.trial) return config;
  const draft = customReviewerSchema.safeParse(job.trialReviewer);
  if (!draft.success) throw new Error("The trial's reviewer is no longer valid; start a new trial from the settings");
  return { ...config, reviewers: [{ ...draft.data, enabled: true }] };
}

// The config a trial stores keeps only the draft's id and name (what the
// review page reads to name its findings): every member reads the stored
// config, and the draft is an admin's unsaved work. The run itself uses the
// whole draft; a re-run reads it from trialReviewer.
export function storedTrialConfig(config: Config, job: Pick<ReviewJob, "trial" | "trialReviewer">): unknown {
  if (!job.trial) return config;
  const draftId = (job.trialReviewer as { id?: unknown } | null)?.id;
  return {
    ...config,
    reviewers: config.reviewers.map((reviewer) =>
      reviewer.id === draftId ? { id: reviewer.id, name: reviewer.name, enabled: true } : reviewer,
    ),
  };
}

// Loads everything a review needs, runs it, publishes it and stores the
// result. Anything thrown before the review starts (the repository vanished,
// the forge is down, no model key) fails the job through the worker, and
// nothing has been posted yet. Problems inside the review or while publishing
// are recorded instead.
export async function runJob(job: ReviewJob, deps: RunJobDeps = defaultDeps): Promise<void> {
  const progress = progressRecorder(job, deps.recordProgress);
  try {
    await runClaimedJob(job, deps, progress);
  } finally {
    // However the run ends, no progress write outlives it. One that lands
    // after the result changes nothing: recordProgress only writes running jobs.
    await progress.flush();
  }
}

async function runClaimedJob(job: ReviewJob, deps: RunJobDeps, progress: ProgressRecorder): Promise<void> {
  const repo = await prisma.repository.findUnique({
    where: { id: job.repositoryId },
    include: { connection: { include: { workspace: { select: { reviewSettings: true, name: true } } } } },
  });
  if (!repo) {
    throw new Error(NO_REPOSITORY_REASON);
  }
  // Turning a repository off cancels its jobs, but one claimed just before the
  // cancel still lands here. Checked here rather than in claimNext, which would
  // leave such a job queued until the repository came back on.
  if (!repo.enabled) {
    const error = repo.accessLostAt ? ACCESS_LOST_REASON : DISABLED_REASON;
    await complete(job.id, job.attempts, { status: "skipped", verdict: null, error });
    return;
  }
  // Queued before the forge refused the credentials. Dashboard reviews and
  // reruns still get a run, which doubles as a check of a replaced token;
  // `/sentryward review` comments arrive through the paused repository hook
  // and are dropped there.
  if (repo.connection.credentialsRejectedAt && job.trigger === "webhook") {
    await complete(job.id, job.attempts, { status: "skipped", verdict: null, error: CREDENTIALS_REJECTED_REASON });
    return;
  }

  progress.set({ stage: "fetching" });
  const forge = deps.adapterFor(repo.connection);
  const saved = {
    globalSettings: repo.connection.workspace.reviewSettings,
    repoSettings: repo.settings,
    directories: repo.directories,
    followGlobal: repo.followGlobal,
  };
  // The repository file can only be read once the change is known, so the
  // first reads go by the dashboard settings alone. The folder is not known
  // either (it depends on the files), so any folder that asks for fresh reads
  // gets them.
  const cacheFor = (disabled: boolean) => (disabled ? undefined : deps.cache);
  const savedDisablesCache = loadDashboardConfigs(saved).some((config) => config.review.disableCache);
  // The PR may have moved since the job was queued; review what is there now
  // and record which head that was.
  let changeSet: ChangeSet;
  try {
    changeSet = await forge.getChange(repo.fullPath, job.number, cacheFor(savedDisablesCache));
  } catch (err) {
    // A refusal for one change (a deleted MR, a repository the token lost)
    // says nothing about the connection, so it is flagged only when the
    // account check is refused too. GitHub App connections are never flagged
    // (an uninstall detaches them), so they skip the extra check.
    const refused =
      repo.connection.kind !== "github_app" &&
      isCredentialRejection(err) &&
      (await connectionRefused(repo.connection, deps).catch(() => false));
    if (!refused) throw err;
    await recordCredentials(repo.connection, false);
    throw new Error(CREDENTIALS_REJECTED_REASON);
  }
  if (repo.connection.credentialsRejectedAt) await recordCredentials(repo.connection, true);
  // The job a push queued can start before GitLab has diffed that push, and
  // would then review the previous diff. A short wait usually gets the new
  // one; if not, the review goes ahead and the lag holds back the approval
  // (publish/approve.ts approvalHoldReasons).
  for (const wait of deps.diffWaitMs ?? []) {
    if (changeSet.liveHeadSha === undefined) break;
    await new Promise((resolve) => setTimeout(resolve, wait));
    changeSet = await forge.getChange(repo.fullPath, job.number, cacheFor(savedDisablesCache));
  }
  // Stored now, not with the result, so a run that is skipped, cancelled or
  // fails from here on can still be found by the change's title.
  await recordTitle(job.id, changeSet.title, changeSet.authorId);
  const loadConfig = () =>
    loadReviewConfig({
      adapter: forge,
      project: repo.fullPath,
      ref: changeSet.forgeRef.baseSha,
      ...saved,
      changedFiles: changeSet.files,
      cache: cacheFor(savedDisablesCache),
      // Asked for this run only, so it outranks every saved layer and the
      // repository file, and is never saved itself.
      ...(job.deep ? { trigger: { review: { deep: { enabled: true } } } } : {}),
    });
  let loaded = await loadConfig();
  // The repository file asked for fresh reads after a cached one was used.
  // The folder was picked from the cached file list, so it is picked again
  // from the fresh one.
  if (loaded.config.review.disableCache && !savedDisablesCache && deps.cache) {
    changeSet = await forge.getChange(repo.fullPath, job.number);
    await recordTitle(job.id, changeSet.title, changeSet.authorId);
    loaded = await loadConfig();
  }
  const config = withTrialReviewer(loaded.config, job);
  // A push someone asked for while it waited answers that request, so the
  // burst pause never skips it (see enqueue). A review command is honoured
  // only while commands are on; a stamp that is not honoured is cleared, so
  // the stamps left on reviewed jobs are the ones that ended a pause
  // (worker/burst.ts reads them).
  const pausable = job.trigger === "webhook" && job.event === "push" && config.triggers.pauseOnBurst;
  if (pausable && job.requestedBy && !honoursRequest(job.requestedBy, config)) {
    await prisma.reviewJob.updateMany({
      where: { id: job.id, status: "running", attempts: job.attempts, requestedBy: "comment" },
      data: { requestedAt: null, requestedBy: null },
    });
  }
  // Read only when it can matter, so other jobs pay no extra queries.
  const burst =
    pausable && !(job.requestedBy && honoursRequest(job.requestedBy, config))
      ? await pushBurst(job, config.triggers.pauseWindowMinutes)
      : undefined;
  const skip = skipReason(job, config, changeSet, burst);
  if (skip) {
    // An earlier approval must not carry over to commits this run will not
    // review. A trial posts nothing, so it touches no approval either.
    if (!job.trial) {
      await withdrawStaleApproval(forge, job, config, changeSet, skip, {
        hold: () =>
          holdChangeLock("approval", repo.id, job.number, { timeoutMs: SKIP_APPROVAL_LOCK_MS, waitMs: SKIP_APPROVAL_LOCK_WAIT_MS }),
        // A run cancelled or overtaken while it waited speaks for nothing,
        // and a change that moved is a newer push's (its own job decides) or
        // a retarget's (its webhook withdraws).
        current: async () =>
          (await claimState(job.id, job.attempts)) === "owned" &&
          stillAsSeen(await forge.getChangeHead(repo.fullPath, job.number), changeSet),
      });
    }
    const finishSkipped = () =>
      complete(job.id, job.attempts, {
        status: "skipped",
        verdict: null,
        resolvedConfig: { config: storedTrialConfig(config, job), sources: loaded.sources, repoFile: loaded.repoFile, directory: loaded.directory },
        error: skip,
        headSha: changeSet.forgeRef.headSha,
        baseSha: changeSet.forgeRef.baseSha,
        // A request stamped since the job was read must not be dropped with it.
        unrequested: skip === BURST_PAUSED_REASON,
      });
    if (skip !== BURST_PAUSED_REASON) {
      await finishSkipped();
      return;
    }
    if (!(await pausedSkipAnswered(job, config, finishSkipped))) return;
  }

  // A trial posts nothing: no progress note, comments or commit status.
  const publishing = !job.trial && publishes(config);
  progress.plan(reviewSteps(config, { publishing }));
  progress.set({ stage: "preparing" });
  // A trial is read for its reviewer's findings, so it skips the walkthrough
  // rather than pay for a summary nobody will see posted.
  const walkthrough = !job.trial && walkthroughEnabled(job.trigger, config, changeSet.isDraft);
  // Only the models this review will call are checked, so a walkthrough,
  // verify or specialist model left set while that pass is off does not fail
  // the job; config already holds a run's own request for a deep review.
  // Deep review on "auto" may never run the specialists, so there their own
  // model is optional: one that cannot be called (no key, the wrong official
  // connection, refused by the privacy policy) is dropped with a warning and
  // the specialists use llm.model, rather than failing every review.
  const primary = [modelChain(config.llm, "review")[0]];
  if (walkthrough) primary.push(modelChain(config.llm, "walkthrough")[0]);
  if (verifies(config)) primary.push(modelChain(config.llm, "verify")[0]);
  const specialistModel = modelChain(config.llm, "specialist")[0];
  if (config.review.deep.enabled === true) primary.push(specialistModel);
  const models = [...new Set(primary)];
  const optionalSpecialist =
    config.review.deep.enabled === "auto" && !models.includes(specialistModel) ? specialistModel : undefined;
  const specialistInstead = "the deep review specialists use llm.model";

  // Prices are loaded before any model call, so a failed lookup ends the job
  // before tokens are spent rather than losing a review already paid for.
  const [credentials, priceOverrides] = await Promise.all([
    deps.credentialsFor(repo.connection.workspaceId),
    priceOverridesFor(repo.connection.workspaceId),
  ]);
  const {
    keys,
    baseUrls,
    endpoint,
    fallbackModels: keyed,
    optional: usableSpecialist,
    warnings: llmWarnings,
  } = resolveLlm(config, models, credentials, {
    optional: optionalSpecialist ? [optionalSpecialist] : [],
    optionalLabel: "Specialist model",
    optionalInstead: specialistInstead,
  });
  const warnings = [...loaded.warnings, ...llmWarnings];

  // The privacy policy is checked against every model this run may call before
  // anything is posted: a refused primary model fails the job with the policy's
  // reason, a refused fallback is left out as an unkeyed one is. The repository
  // file can name any model, so this is checked here rather than on save.
  const policy = await (deps.policyFor ?? policyFor)(repo.connection.workspaceId);
  // The guard fails closed on a model it never checked, so every model a
  // pass may be routed to is listed, the specialists' included.
  const configured = [
    ...modelChain(config.llm, "review"),
    ...modelChain(config.llm, "walkthrough"),
    ...modelChain(config.llm, "verify"),
    ...modelChain(config.llm, "specialist"),
  ];
  const guard = await guardModels(policy, [...models, ...keyed, ...configured], endpoint, baseUrls, deps.resolveHost);
  const refused = models.find((model) => guard.rejected.has(model));
  if (refused) throw guard.rejected.get(refused)!;
  const fallbackModels = keyed.filter((model) => {
    const violation = guard.rejected.get(model);
    if (violation) warnings.push(`Fallback model ${model} skipped: ${violation.message}`);
    return !violation;
  });
  let keepSpecialist = !optionalSpecialist || usableSpecialist.length > 0;
  const specialistViolation = optionalSpecialist && keepSpecialist ? guard.rejected.get(optionalSpecialist) : undefined;
  if (specialistViolation) {
    warnings.push(`Specialist model ${optionalSpecialist} skipped: ${specialistViolation.message}; ${specialistInstead}`);
    keepSpecialist = false;
  }
  const reviewConfig: Config = {
    ...config,
    llm: { ...config.llm, fallbackModels, ...(keepSpecialist ? {} : { specialistModel: null }) },
  };
  const audit: AuditContext = {
    workspaceId: repo.connection.workspaceId,
    workspaceName: repo.connection.workspace.name,
    repositoryId: repo.id,
    repository: `${repo.host}/${repo.fullPath}`,
    changeNumber: job.number,
    jobId: job.id,
  };

  const targetUrl = `${env.CLIENT_ORIGIN}/reviews/${job.id}`;
  const ref = changeSet.forgeRef;
  const resolvedConfig = { config: storedTrialConfig(config, job), sources: loaded.sources, repoFile: loaded.repoFile, directory: loaded.directory };

  // A person can cancel any running job, so it is always watched. Closing the
  // change cancels its queued jobs from the webhook; with abortOnClose this also
  // catches the rest: a close the webhook missed, and one that lands mid-review.
  // A run that lost its claim (failed on timeout, recovered and claimed again,
  // or overtaken by a newer job for the change) stops too, so it never
  // publishes for a job it no longer owns.
  // The change being closed or merged is noticed whatever abortOnClose says,
  // for the backlog (the webhook may have missed it): with abortOnClose off
  // that costs one forge read per check until a close is seen, and the review
  // still finishes. It is recorded once the run is done (recordSeenClose); the
  // worker applies the merge only when no review of the change is queued or
  // running, so this run's findings are synced before they are promoted.
  let cancelledBy: "manual" | "closed" | "disabled" | "lost" | undefined;
  let seenClosed: "closed" | "merged" | undefined;
  const ownsClaim = async () => {
    const claim = await claimState(job.id, job.attempts);
    if (claim === "owned") return true;
    cancelledBy = claim === "cancelled" ? "manual" : claim;
    return false;
  };
  const watch = watchForClose(async () => {
    if (!(await ownsClaim())) return true;
    if (!seenClosed) {
      const { state } = await forge.getChangeHead(repo.fullPath, job.number);
      if (state !== "closed" && state !== "merged") return false;
      seenClosed = state;
    }
    if (!config.triggers.abortOnClose) return false;
    cancelledBy = "closed";
    return true;
  }, deps.closeCheckIntervalMs ?? CLOSE_CHECK_INTERVAL_MS);
  const recordSeenClose = async () => {
    if (!seenClosed) return;
    await recordChangeStateQuietly({ repositoryId: repo.id, number: job.number, state: seenClosed, baseBranch: changeSet.baseRef });
  };
  // Whether the summary comment (progress note or review) is on the change, so
  // a cancel knows to replace it.
  let summaryPosted = false;
  const cancel = async (posted: boolean) => {
    watch.stop();
    // The job belongs to whoever holds it now: the worker that failed it, or
    // another run that claimed it again. complete() is scoped to this attempt,
    // but a comment or commit status posted here would still overwrite that
    // run's own.
    if (cancelledBy === "lost") return;
    const reason =
      cancelledBy === "closed" ? CLOSED_REASON : cancelledBy === "disabled" ? DISABLED_REASON : "Review cancelled";
    // Best effort, and only over what this run already put on the change.
    if (summaryPosted) {
      await forge.upsertSummaryComment(ref, cancelledMarkdown(reason)).catch(() => undefined);
    }
    if (posted && config.output.postCheck) {
      // A repository turned off runs no more reviews, so an error here would
      // block a required check for good; success clears it.
      const status: CommitStatus =
        cancelledBy === "disabled"
          ? { state: "success", description: "Reviews turned off for this repository", targetUrl }
          : {
              state: "error",
              description: cancelledBy === "closed" ? "Review cancelled: the change was closed" : "Review cancelled",
              targetUrl,
            };
      await forge.setCommitStatus(ref, status).catch(() => undefined);
    }
    // A manual or turn-off cancel already stored its reason and status, so
    // this only finishes a job the change being closed stopped.
    await complete(job.id, job.attempts, {
      status: "cancelled",
      verdict: null,
      resolvedConfig,
      error: reason,
      headSha: ref.headSha,
      baseSha: ref.baseSha,
    });
    // A cancelled run syncs nothing, so the change's earlier review speaks for it.
    await recordSeenClose();
  };
  if (await watch.closedNow()) {
    await cancel(false);
    return;
  }

  if (publishing) {
    // Best effort: a review must not fail because its progress note did.
    if (config.output.postSummary) {
      // Whether this review will have findings is not known yet, so under
      // output.summaryOnlyWithFindings the note only replaces a summary an
      // earlier run left and never starts one a clean run would leave behind.
      await forge
        .upsertSummaryComment(ref, progressMarkdown(changeSet, { targetUrl }), {
          create: !config.output.summaryOnlyWithFindings,
        })
        .then((id) => {
          if (id) summaryPosted = true;
        })
        .catch((err: unknown) => {
          warnings.push(`Progress comment failed: ${message(err)}`);
        });
    }
    if (config.output.postCheck) {
      await forge.setCommitStatus(ref, pendingStatus(targetUrl)).catch((err: unknown) => {
        warnings.push(`Pending status failed: ${message(err)}`);
      });
    }
  }

  const issues = walkthrough
    ? await walkthroughIssues(forge, changeSet, config, warnings, { repositoryId: repo.id, number: job.number })
    : undefined;
  // Probed with the fallbacks the policy allows, not every configured one.
  const capabilities = await prepareCapabilities({
    workspaceId: repo.connection.workspaceId,
    config: reviewConfig,
    keys,
    endpoint,
    baseUrls,
    probe: auditedProbe(deps.probe ?? probeModel, audit, guard),
    warnings,
  });
  const generateOptions: GenerateOptions = { ledger: capabilities.ledger, override: config.llm.capabilities };
  const generate = auditedGenerate(deps.generateFor(keys, endpoint, baseUrls, generateOptions), guard.target, audit, guard);
  const generateAgentic =
    config.review.context === "agentic"
      ? auditedGenerateAgentic(
          (deps.generateAgenticFor ?? createGenerateAgentic)(keys, endpoint, baseUrls, generateOptions),
          guard.target,
          audit,
          guard,
        )
      : undefined;
  // Files and directory listings at the head sha never change, so they share
  // the config file's cache key shape. Code search results are not fixed by a
  // sha and stay uncached.
  const fileCache = cacheFor(config.review.disableCache);
  const context: ContextSource = {
    readFile: (path) =>
      cached(fileCache, cacheKey("file", forge.host, repo.fullPath, path, ref.headSha), () =>
        forge.getFileAtRef(repo.fullPath, path, ref.headSha),
      ),
    searchCode: (term) => forge.searchCode(repo.fullPath, term, ref.headSha),
    listDir: (path) =>
      cached(fileCache, cacheKey("dir", forge.host, repo.fullPath, path, ref.headSha), () =>
        forge.listDirAtRef(repo.fullPath, path, ref.headSha),
      ),
  };
  // Findings this team dismissed as false positives or deliberate: never repost
  // them on this change, and tell the model what the repo has recently rejected.
  // fix_later / not_specified are not suppression signals.
  let ignoredFingerprints: Set<string> | undefined;
  let rejectedFindings: RejectedFinding[] | undefined;
  if (config.review.suppressIgnored) {
    const dismissed = { in: ["false_positive", "intentional"] satisfies IgnoreReason[] };
    const [sameChange, openRows, recent] = await Promise.all([
      prisma.finding.findMany({
        where: { repositoryId: repo.id, number: job.number, state: "ignored", ignoreReason: dismissed },
        select: { fingerprint: true, mergedFingerprints: true },
      }),
      prisma.finding.findMany({
        where: { repositoryId: repo.id, number: job.number, state: "open" },
        select: { fingerprint: true },
      }),
      prisma.finding.findMany({
        where: { repositoryId: repo.id, state: "ignored", ignoreReason: dismissed },
        orderBy: { ignoredAt: "desc" },
        take: MAX_REJECTED_FINDINGS,
        select: { title: true, category: true, file: true, ignoreNote: true },
      }),
    ]);
    // A dismissed merged finding suppresses every report merged into it: the
    // dismissed fingerprint alone is dropped before any merge, so its twin
    // would come back with nothing to merge into. A twin a later run reported
    // as a finding of its own and that is still open is left alone: dropping
    // it would resolve that row as if fixed, though nobody fixed or dismissed it.
    const open = new Set(openRows.map((row) => row.fingerprint));
    ignoredFingerprints = new Set(
      sameChange.flatMap((row) => [row.fingerprint, ...row.mergedFingerprints.filter((merged) => !open.has(merged))]),
    );
    rejectedFindings = recent.map((row) => ({
      title: row.title,
      category: row.category,
      file: row.file,
      ...(row.ignoreNote ? { note: row.ignoreNote } : {}),
    }));
  }

  const tools = config.review.toolFindings ? await toolAnnotations(forge, changeSet, warnings) : undefined;

  const increment = await incrementFor({
    job,
    project: repo.fullPath,
    changeSet,
    config,
    forge,
    cache: fileCache,
    warnings,
  });

  let result;
  try {
    // From the base revision, like the repository file: a change must not be
    // able to steer its own review. Off means no forge calls at all. An
    // incremental review takes guidance only for the files it reviews again, so
    // folders it leaves alone neither cost reads nor use up maxChars. Loaded
    // inside the try so a failure still stops the watch and keeps what the
    // capability probes learned; the watch's signal stops the reads if the
    // review is cancelled meanwhile.
    let agentFiles: AgentFile[] | undefined;
    if (config.review.agentFiles.enabled) {
      const loadedFiles = await loadAgentFiles({
        adapter: forge,
        project: repo.fullPath,
        ref: changeSet.forgeRef.baseSha,
        changedFiles: increment ? changeSet.files.filter((file) => increment.paths.has(file.path)) : changeSet.files,
        ignorePaths: config.ignorePaths,
        maxChars: config.review.agentFiles.maxChars,
        cache: fileCache,
        signal: watch.signal,
      });
      agentFiles = loadedFiles.files;
      warnings.push(...loadedFiles.warnings);
    }

    result = await runReview(
      {
        changeSet,
        config: { ...reviewConfig, output: { ...config.output, walkthrough } },
        warnings,
        issues,
        ignoredFingerprints,
        rejectedFindings,
        increment,
        toolAnnotations: tools,
        ...(job.focus ? { focus: job.focus } : {}),
        ...(agentFiles?.length ? { agentFiles } : {}),
      },
      {
        generate: abortableGenerate(generate, watch.signal),
        context,
        onProgress: progress.set,
        ...(generateAgentic ? { generateAgentic: abortableGenerateAgentic(generateAgentic, watch.signal) } : {}),
      },
    );
  } finally {
    watch.stop();
    // What the calls learned holds whether or not this run is kept.
    await capabilities.persist();
  }
  if (capabilities.usage.length) result = { ...result, usage: [...capabilities.usage, ...result.usage] };
  // Costs are fixed here, at the workspace's prices, before anything renders
  // or stores them.
  result = { ...result, usage: priceUsage(result.usage, priceOverrides) };
  // Nothing is published for a review cancelled or a change no longer open.
  if (await watch.closedNow()) {
    await cancel(publishing);
    return;
  }
  if (job.trial) {
    result = { ...result, warnings: [...result.warnings, TRIAL_WARNING] };
  }

  // What became of the earlier findings goes into the result itself, so the
  // summary comment and any later re-render of it show the same thing. A
  // trial's findings are never synced, so it has no lifecycle to tell.
  const findings = job.trial
    ? []
    : await prisma.finding.findMany({
        where: { repositoryId: repo.id, number: job.number },
        select: KNOWN_FINDING,
      });
  const lifecycle = job.trial ? undefined : findingLifecycle(findings, result);
  if (lifecycle) result = { ...result, lifecycle };

  let publication = null;
  let threadOutcome: ThreadOutcome | null = null;
  // Held from the approval write until the job is stored, so a retarget
  // webhook sees either no approval from this run or its record
  // (services/providers/retarget.ts). Released in the finally below.
  let approvalLock: HeldLock | undefined;
  let stored = false;
  try {
    if (publishing) {
      const already = await prisma.postedFinding.findMany({
        where: { repositoryId: repo.id, number: job.number },
        select: { fingerprint: true },
      });
      // The same transitions syncFindings writes after the job is stored, plus
      // thread updates an earlier run could not make.
      const threads = threadOperations(findings, findingTransitions(findings, result));
      progress.set({ stage: "publishing" });
      publication = await publishReview({
        publisher: forge,
        changeSet,
        result,
        config,
        postedFingerprints: new Set(already.map((row) => row.fingerprint)),
        resolvedFingerprints: threads.resolve,
        reopenedFingerprints: threads.reopen,
        targetUrl,
        // A cancel can land while publishing; the watch is stopped by now, so
        // the claim is checked before each step instead.
        proceed: ownsClaim,
        beforeApproval: async () => {
          approvalLock = await holdChangeLock("approval", repo.id, job.number, { timeoutMs: deps.approvalLockMs ?? APPROVAL_LOCK_MS });
        },
      });
      if (publication.summaryCommentId) summaryPosted = true;
      // Like the lifecycle: the summary was rendered with it, so a re-render
      // from the stored result must hold back the same findings.
      if (publication.heldBack) result = { ...result, heldBack: publication.heldBack };
      if (resolvesThreads(config)) {
        threadOutcome = { attempted: [...threads.resolve, ...threads.reopen], failed: publication.threadsFailed ?? [] };
      }
      if (publication.inlinePosted.length) {
        await prisma.postedFinding.createMany({
          data: publication.inlinePosted.map((posted) => ({
            repositoryId: repo.id,
            number: job.number,
            fingerprint: posted.fingerprint,
            forgeCommentId: posted.forgeCommentId,
          })),
          skipDuplicates: true,
        });
      }
      // The comments that did go up are recorded above so a later run does not
      // repost them; the job itself keeps the cancel, and findings are not synced.
      if (publication.stopped) {
        await cancel(true);
        return;
      }
    }

    // The hold ran out before the job could be stored: a retarget webhook may
    // have read the change and the record meanwhile, and decided without this
    // run's approval. The lock is taken again and the approval checked against
    // the change as it stands, so the record stored below is true of it.
    if (approvalLock && !approvalLock.held()) {
      console.error(`[worker] approval lock for job ${job.id} ran out before the job was stored; checking the approval again`);
      await approvalLock.release();
      approvalLock = await holdChangeLock("approval", repo.id, job.number, { timeoutMs: deps.approvalLockMs ?? APPROVAL_LOCK_MS }).catch((err: unknown) => {
        console.error(`[worker] could not lock the approval for job ${job.id} again`, err);
        return undefined;
      });
      if (publication) await recheckApproval(forge, repo.fullPath, job.number, changeSet, publication);
    }

    // A review that ran but could not be fully published is partial: the result
    // stands, and the job says what did not reach the forge.
    const errors = [...result.errors, ...(publication?.errors ?? [])];
    const status = result.status === "completed" && publication?.errors.length ? "partial" : result.status;
    // recordProgress only writes running jobs, so a stage still queued behind
    // an earlier write (publishing, after a quick publish) would be dropped
    // once the job is stored. Waiting here lets the last stage reach the row.
    await progress.flush();
    stored = await complete(job.id, job.attempts, {
      status,
      verdict: result.verdict.verdict,
      result,
      summary: summarize(result),
      publication,
      resolvedConfig,
      error: errors.length ? errors.join("\n") : null,
      headSha: ref.headSha,
      baseSha: ref.baseSha,
    });
  } finally {
    await approvalLock?.release();
  }
  // A run superseded or cancelled meanwhile no longer speaks for the change,
  // and a trial never does. The review itself is stored by now, so a failed
  // sync must not fail the job.
  if (stored && !job.trial) {
    await syncFindings({
      repositoryId: repo.id,
      number: job.number,
      jobId: job.id,
      author: changeSet.author,
      result,
      threads: threadOutcome,
    }).catch(
      (err: unknown) => console.error(`[worker] could not sync findings for job ${job.id}`, err),
    );
    // After the sync. Applying waits for this job to leave "running", so the
    // merge promotes this run's findings and resolves with this run's result.
    await recordSeenClose();
  }
}

// Finishes a push the burst pause skips, unless a request was stamped on it
// since the job was read (see enqueue): true means review it after all. A
// stamp that is not honoured (a review command while commands are off) is
// cleared and the skip tried again; each retry needs another request to land
// in between, so the loop ends.
async function pausedSkipAnswered(
  job: ReviewJob,
  config: { triggers: { command: boolean } },
  finishSkipped: () => Promise<boolean>,
): Promise<boolean> {
  for (;;) {
    if (await finishSkipped()) return false;
    const now = await prisma.reviewJob.findUnique({
      where: { id: job.id },
      select: { status: true, attempts: true, requestedBy: true },
    });
    // Cancelled or taken over by another attempt: not this run's to finish.
    if (!now || now.status !== "running" || now.attempts !== job.attempts) return false;
    if (now.requestedBy && honoursRequest(now.requestedBy, config)) return true;
    await prisma.reviewJob.updateMany({
      where: { id: job.id, status: "running", attempts: job.attempts, requestedBy: "comment" },
      data: { requestedAt: null, requestedBy: null },
    });
  }
}

// Whether a request stamped on a push job (see enqueue) is honoured: a review
// command only while commands are on, as skipReason treats a comment job.
function honoursRequest(requestedBy: ReviewJob["trigger"], config: { triggers: { command: boolean } }): boolean {
  return requestedBy === "manual" || (requestedBy === "comment" && config.triggers.command);
}
