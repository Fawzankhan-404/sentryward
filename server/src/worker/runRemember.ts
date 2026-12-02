import { env } from "../config/env.ts";
import type { ForgeConnection, Prisma, RememberRequest } from "../generated/prisma/client.ts";
import type { Resolve } from "../lib/hostSafety.ts";
import { prisma } from "../lib/prisma.ts";
import { ruleSchema, type Rule } from "../review/config/schema.ts";
import { REPLY_MARKER } from "../review/core/markers.ts";
import type { ForgeRef } from "../review/core/models.ts";
import { coversRule, matchesDiscarded, repoLabel, rulesApplyingTo, type StoredEvidence } from "../review/learn/suggest.ts";
import { abortableGenerate, createGenerate, type ApiKeys, type Endpoint, type Generate, type ProviderBaseUrls } from "../review/llm/providers.ts";
import { draftRememberedRule } from "../review/llm/ruleSuggest.ts";
import { BRAND_FOOTER } from "../review/render/markdown.ts";
import { adapterForConnection, type Forge } from "../services/forge.ts";
import { llmCredentialsFor } from "../services/llm.ts";
import { auditedGenerate } from "../services/llmAudit.ts";
import { policyFor, type EffectivePolicy } from "../services/privacyPolicy.ts";
import { LIMIT_REASONS } from "../services/rememberRequests.ts";
import { CLOSE_CHECK_INTERVAL_MS, watchForClose } from "./closeWatch.ts";
import { failureKind } from "./failureKind.ts";
import type { LlmCredentials } from "./llmEndpoint.ts";
import { finishRemember, retryRemember } from "./rememberQueue.ts";
import { ruleHistoryCutoff } from "./retention.ts";
import { knownRules, workspaceSuggestModel } from "./ruleSuggestions.ts";

// Drafts one "/sentryward remember <convention>" request into a pending rule
// suggestion for an admin (controllers/ruleSuggestions.controller.ts), then
// answers on the change. Nothing reaches a config layer from here.

// The per-change limit is decided as requests arrive (services/rememberRequests.ts).
// Pending suggestions from the command a workspace may hold: each one is an
// admin decision, and each request a model call.
export const MAX_PENDING_COMMAND_SUGGESTIONS = 20;
export type RememberOutcome = "drafted" | "turned_off" | "excluded" | "declined" | "blocked" | "limited";

export const USAGE = "Use `/sentryward remember <convention>`, for example `/sentryward remember Never call the database from a controller.`";

// Only these fixed limit sentences are ever posted as a reason.
const KNOWN_LIMIT_REASONS = new Set<string>(Object.values(LIMIT_REASONS));

// Reasons kept on the request for a decline Sentryward made itself. Only
// fixed text is stored: the model's own reason for declining could quote the
// request, and would outlive its text once suggestions are turned off.
const DISCARDED_REASON = "an admin already rejected a rule like this one.";
const COVERED_REASON = "an existing or pending rule already covers this one.";

export interface RunRememberDeps {
  adapterFor: (connection: ForgeConnection) => Forge;
  generateFor: (keys: ApiKeys, endpoint?: Endpoint, baseUrls?: ProviderBaseUrls) => Generate;
  credentialsFor: (workspaceId: string) => Promise<LlmCredentials>;
  policyFor: (workspaceId: string) => Promise<EffectivePolicy>;
  resolveHost?: Resolve;
  // How often the request is checked, while the model answers, to still be wanted.
  checkIntervalMs?: number;
}

const defaultDeps: RunRememberDeps = {
  adapterFor: adapterForConnection,
  generateFor: createGenerate,
  credentialsFor: llmCredentialsFor,
  policyFor,
};

// Marks an answer (top-level or in a thread) as the one for this request, so
// a rerun edits it instead of posting another.
export function rememberMarker(commentId: string): string {
  return `<!-- sentryward:remember=${commentId} -->`;
}

function suggestionsLink(): string {
  return `${env.CLIENT_ORIGIN}/rule-suggestions`;
}

// Posted on the forge, so it is fixed text: no model output (which saw the
// rules of every repository in the workspace, not only this one's), and no
// model, host or setting value. The drafted rule itself is on the Rule
// suggestions page, for those allowed to see it.
export function rememberAnswer(outcome: RememberOutcome, reason?: string | null): string {
  switch (outcome) {
    case "drafted":
      return [
        "Drafted a rule from this request for an admin to review.",
        "",
        `It applies to reviews once approved on the [Rule suggestions](${suggestionsLink()}) page, where it can be edited first.`,
      ].join("\n");
    case "turned_off":
      return "Rule suggestions are turned off for this workspace, so the convention text was not kept and no rule was drafted. A workspace admin can turn them on under Rule suggestions.";
    // Generic on purpose: the change is public to its readers, and which
    // accounts a workspace excludes is an admin decision shown only on the
    // dashboard.
    case "excluded":
      return "No rule was drafted from this request.";
    case "blocked":
      return "This workspace's privacy settings do not allow the model used for rule suggestions, so no rule was drafted.";
    case "limited":
      return reason && KNOWN_LIMIT_REASONS.has(reason) ? reason : "Too many requests to remember a convention; try again later.";
    case "declined":
      return `No rule was drafted. A request needs to state a convention about code that a reviewer can check, and not one the workspace already has or has rejected. ${USAGE}`;
  }
}

function withFooter(text: string, marker?: string): string {
  return [text, "", BRAND_FOOTER, REPLY_MARKER, ...(marker ? [marker] : [])].join("\n");
}

// Parts of a rule that can go without losing what it says.
const OPTIONAL_RULE_FIELDS = new Set(["pattern", "good", "bad", "paths", "category"]);

// The drafted rule as ruleSchema accepts it. A pattern RE2 refuses (or any
// other invalid optional part) is dropped rather than losing the request: the
// description still states the convention, and an admin can add a pattern.
// Only the invalid parts go: dropping valid paths with a bad pattern would
// widen the rule to every file.
function validRule(draft: Record<string, unknown>): Rule | null {
  const parsed = ruleSchema.safeParse(draft);
  if (parsed.success) return parsed.data;
  const invalid = new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? "")));
  if (![...invalid].every((field) => OPTIONAL_RULE_FIELDS.has(field))) return null;
  const retried = ruleSchema.safeParse(Object.fromEntries(Object.entries(draft).filter(([field]) => !invalid.has(field))));
  return retried.success ? retried.data : null;
}

// The id, or the first free "<id>-2", "<id>-3"... An explicit request is not
// dropped for a name clash, as a weekly draft is.
function freeId(id: string, taken: ReadonlySet<string>): string {
  if (!taken.has(id)) return id;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const candidate = `${id.slice(0, 64 - suffix.length)}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

class StaleRun extends Error {
  constructor() {
    super("The remember request is no longer this run's to finish");
  }
}

// Stores the outcome, for this claim only: a run that outlived its bound (and
// was failed, or claimed again) must not decide over its successor. Turning
// suggestions off, or excluding the author, is answered by forgetting the
// words: the row stays for the reply and its idempotency, the text does not.
// Only the first decision stands: saving the settings decides an undecided
// request (turned off or excluded) even while this claim runs, and a decline
// reached afterwards must not replace that. The stored decision is returned,
// so the answer posted is the one recorded.
async function decide(
  request: RememberRequest,
  outcome: RememberOutcome,
  reason?: string | null,
  db: Prisma.TransactionClient = prisma,
): Promise<{ outcome: RememberOutcome; reason?: string | null }> {
  const claim = { id: request.id, status: "running" as const, attempts: request.attempts };
  const updated = await db.rememberRequest.updateMany({
    where: { ...claim, outcome: null },
    data: { outcome, reason: reason ?? null, ...(outcome === "turned_off" || outcome === "excluded" ? { text: "" } : {}) },
  });
  if (updated.count > 0) return { outcome, reason };
  const stored = await db.rememberRequest.findFirst({ where: claim, select: { outcome: true, reason: true } });
  if (!stored?.outcome) throw new StaleRun();
  return { outcome: stored.outcome as RememberOutcome, reason: stored.reason };
}

// Whether the request is still this claim's to answer. The run's own bound
// aborts it, but stale-lock recovery only moves the row on, so this is read
// before posting. Recovery between this read and the forge call (or after the
// post, before the row is finished) is covered by the answer's marker: the
// next claim edits that answer rather than posting another. Only two writes
// in flight at once can still both post.
async function stillClaimed(request: RememberRequest): Promise<boolean> {
  return (await prisma.rememberRequest.count({ where: { id: request.id, status: "running", attempts: request.attempts } })) > 0;
}

function isExcluded(excluded: readonly string[], actor: string): boolean {
  return excluded.some((login) => login.toLowerCase() === actor.toLowerCase());
}

// Whether this claim of the request may still go on: suggestions are on, and
// the row is still running under this claim with its text. Turning suggestions
// off, or excluding the author, blanks a running request's text
// (saveRuleSuggestionSettings), so undoing that before the next check does not
// make it wanted again.
async function stillWanted(db: Prisma.TransactionClient, request: RememberRequest, workspaceId: string): Promise<boolean> {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT r.id FROM remember_requests r, workspaces w
    WHERE r.id = ${request.id}::uuid AND w.id = ${workspaceId}::uuid
      AND r.status::text = 'running' AND r.attempts = ${request.attempts}
      AND r.text <> '' AND w.rule_suggestions_enabled
  `;
  return rows.length > 0;
}

// Handles one request. The outcome is stored before the answer is posted.
// Once it commits, a rerun (an answer that could not be posted, or a crash:
// see rememberQueue.ts) only posts the answer; it neither calls the model nor
// saves a suggestion again. A crash before the commit can repeat the model
// call. Exceptions before an outcome is stored fail the request without
// posting an answer.
export async function runRemember(request: RememberRequest, deps: RunRememberDeps = defaultDeps, signal?: AbortSignal): Promise<void> {
  const repo = await loadRepo(request.repositoryId);
  if (!repo) throw new Error("The repository is no longer connected");
  // Queued before the repository was turned off.
  if (!repo.enabled) {
    await finishRemember(request.id, { status: "skipped", error: "The repository is disabled" }, request.attempts);
    return;
  }
  const workspace = repo.connection.workspace;
  const repository = repoLabel(repo);

  let outcome = request.outcome as RememberOutcome | null;
  let reason: string | null | undefined = request.reason;
  if (!outcome) {
    const decided = await draft(request, repo, workspace, repository, deps, signal);
    if (decided === EXPIRED) return;
    ({ outcome, reason } = decided);
  }

  // The last moment a timed-out run can stop: a forge call already in flight
  // takes no signal, so it cannot be recalled.
  signal?.throwIfAborted();
  if (!(await stillClaimed(request))) return;
  const text = rememberAnswer(outcome, reason);
  const forge = deps.adapterFor(repo.connection);
  // Marks the answer as this request's, in a thread too, so a rerun edits it.
  const marker = rememberMarker(request.commentId);
  let replyId: string | null = null;
  try {
    if (request.threadId) {
      const target = { project: repo.fullPath, number: request.number };
      replyId = await forge.upsertThreadReply(target, request.threadId, marker, withFooter(text, marker));
    } else {
      // upsertComment reads only the project and number of a ref.
      const ref: ForgeRef = {
        provider: repo.connection.provider,
        host: repo.host,
        project: repo.fullPath,
        number: request.number,
        baseSha: "",
        startSha: "",
        headSha: "",
      };
      replyId = await forge.upsertComment(ref, marker, withFooter(text, marker));
    }
  } catch (err) {
    // The outcome stands (a suggestion may exist): only the answer is retried.
    // Logged and stored by kind, as executeRemember.ts does: the reply body is
    // fixed, but the error is not, and the row outlives its text.
    const kind = failureKind(err);
    console.error(`[worker] could not answer remember request ${request.id}: ${kind}`);
    await retryRemember(request.id, request.attempts, `Could not post the answer: ${kind}`, env.WORKER_MAX_ATTEMPTS, err);
    return;
  }
  await finishRemember(request.id, { status: "done", error: null, ...(replyId ? { replyId } : {}) }, request.attempts);
}

type RepoWithWorkspace = NonNullable<Awaited<ReturnType<typeof loadRepo>>>;
function loadRepo(id: string) {
  return prisma.repository.findUnique({ where: { id }, include: { connection: { include: { workspace: true } } } });
}

// A request whose comment passed the retention period while it was queued:
// handled without an answer, as intake handles one that arrives that late.
const EXPIRED = Symbol("expired");

async function draft(
  request: RememberRequest,
  repo: RepoWithWorkspace,
  workspace: RepoWithWorkspace["connection"]["workspace"],
  repository: string,
  deps: RunRememberDeps,
  signal?: AbortSignal,
): Promise<{ outcome: RememberOutcome; reason?: string | null } | typeof EXPIRED> {
  const workspaceId = workspace.id;
  const settle = (outcome: RememberOutcome, reason?: string | null, db: Prisma.TransactionClient = prisma) =>
    decide(request, outcome, reason, db);

  // Why a request stopped being wanted during the run: its author was
  // excluded, or suggestions were turned off (also when turned back on since,
  // as its text is gone either way).
  const unwanted = async (): Promise<RememberOutcome> => {
    const current = await prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { ruleSuggestionsEnabled: true, ruleSuggestionsExcludedReviewers: true },
    });
    return current?.ruleSuggestionsEnabled && isExcluded(current.ruleSuggestionsExcludedReviewers, request.actor) ? "excluded" : "turned_off";
  };
  if (!workspace.ruleSuggestionsEnabled) return settle("turned_off");
  if (isExcluded(workspace.ruleSuggestionsExcludedReviewers, request.actor)) return settle("excluded");
  if (!request.text.trim()) return settle("declined");

  // A fast path that saves a model call; the save counts again under lock.
  const pendingCommandSuggestions = (db: Prisma.TransactionClient) =>
    db.ruleSuggestion.count({ where: { workspaceId, status: "pending", source: "command" } });
  if ((await pendingCommandSuggestions(prisma)) >= MAX_PENDING_COMMAND_SUGGESTIONS) return settle("limited", LIMIT_REASONS.pending);

  const policy = await deps.policyFor(workspaceId);
  // The same cutoff intake applies: a shorter retention period set while the
  // request waited (or a long queue) must not send words retention would
  // delete. Its text goes now, without waiting for the next sweep.
  if (request.createdAt < ruleHistoryCutoff(policy.retentionDays, new Date())) {
    const expired = await prisma.rememberRequest.updateMany({
      where: { id: request.id, status: "running", attempts: request.attempts, outcome: null },
      data: { text: "", file: null, status: "skipped", error: "Past the retention period", lockedAt: null, finishedAt: new Date() },
    });
    if (expired.count === 0) throw new StaleRun();
    return EXPIRED;
  }
  const setup = await workspaceSuggestModel(workspaceId, workspace.reviewSettings, policy, deps);
  if ("blocked" in setup) {
    console.log("[worker] remember request %s blocked by its workspace's privacy policy: %s", request.id, setup.blocked);
    return settle("blocked");
  }
  const { config, llm, guard, fallbackModels } = setup;
  const known = await knownRules(prisma, workspaceId, workspace.reviewSettings);
  // Only rules that reach this repository count as already covering the
  // request, in the prompt and in the checks: a rule in another repository
  // says nothing about this one.
  const applying = rulesApplyingTo(known.scopedRules, repo.id, undefined);

  // Suggestions may have been turned off since the first check. Checked again
  // now, the last moment before the request text is sent, and while the model
  // answers, aborting the call (fallbacks included) once it is not wanted.
  if (!(await stillWanted(prisma, request, workspaceId))) return settle(await unwanted());
  const watch = watchForClose(
    async () => !(await stillWanted(prisma, request, workspaceId)),
    deps.checkIntervalMs ?? CLOSE_CHECK_INTERVAL_MS,
  );
  const stop = signal ? AbortSignal.any([signal, watch.signal]) : watch.signal;
  const generate = auditedGenerate(abortableGenerate(deps.generateFor(llm.keys, llm.endpoint, llm.baseUrls), stop), guard.target, {
    workspaceId,
    workspaceName: workspace.name,
    repositoryId: repo.id,
    repository,
    changeNumber: request.number,
  }, guard);
  let drafted: Awaited<ReturnType<typeof draftRememberedRule>>;
  try {
    drafted = await draftRememberedRule(
      generate,
      {
        text: request.text,
        repository,
        number: request.number,
        file: request.file,
        existingRules: applying,
        discarded: known.discarded,
      },
      { ...config, llm: { ...config.llm, fallbackModels } },
    );
  } catch (err) {
    if (watch.signal.aborted && !signal?.aborted) return settle(await unwanted());
    throw err;
  } finally {
    watch.stop();
  }
  signal?.throwIfAborted();
  if (!drafted.rule) return settle("declined");
  const rule = validRule(drafted.rule);
  if (!rule) return settle("declined", "the drafted rule was not valid.");
  if (matchesDiscarded(rule, known.allDiscarded)) return settle("declined", DISCARDED_REASON);
  // The prompt asks the model to decline these; it may not.
  if (coversRule(rule, rulesApplyingTo(known.scopedRules, repo.id, rule.paths))) return settle("declined", COVERED_REASON);

  return prisma.$transaction(async (tx) => {
    // FOR NO KEY UPDATE, not FOR SHARE: share locks are compatible, so two
    // requests (or a request and the weekly run's save) could both read the
    // same ids and pending count and both insert. This one conflicts with
    // both, and with saving the settings, which updates this row before
    // deleting what suggestions stored: either that waits for this commit and
    // removes what it writes, or this sees it.
    const [current] = await tx.$queryRaw<{ enabled: boolean; excluded: string[]; review_settings: unknown }[]>`
      SELECT rule_suggestions_enabled AS enabled, rule_suggestions_excluded_reviewers AS excluded, review_settings
      FROM workspaces WHERE id = ${workspaceId}::uuid FOR NO KEY UPDATE
    `;
    // The request under this claim, as stillWanted reads it: a blank text
    // means suggestions were turned off (or the author excluded) during the
    // model call, even if that was undone since.
    const [row] = await tx.$queryRaw<{ status: string; attempts: number; text: string }[]>`
      SELECT status::text AS status, attempts, text FROM remember_requests WHERE id = ${request.id}::uuid FOR UPDATE
    `;
    if (!row || row.status !== "running" || row.attempts !== request.attempts) throw new StaleRun();
    if (current?.enabled && isExcluded(current.excluded, request.actor)) return settle("excluded", null, tx);
    if (!current?.enabled || row.text !== request.text) return settle("turned_off", null, tx);
    // Everything below may have changed during the model call: suggestions
    // created by other requests, a rule discarded or approved meanwhile.
    if ((await pendingCommandSuggestions(tx)) >= MAX_PENDING_COMMAND_SUGGESTIONS) return settle("limited", LIMIT_REASONS.pending, tx);
    const fresh = await knownRules(tx, workspaceId, current.review_settings);
    if (matchesDiscarded(rule, fresh.allDiscarded)) return settle("declined", DISCARDED_REASON, tx);
    if (coversRule(rule, rulesApplyingTo(fresh.scopedRules, repo.id, rule.paths))) return settle("declined", COVERED_REASON, tx);
    const final = { ...rule, id: freeId(rule.id, fresh.takenIds) };
    const excerpt: StoredEvidence["excerpts"][number] = {
      kind: "request",
      repositoryId: repo.id,
      repository,
      number: request.number,
      file: request.file ?? "",
      text: request.text,
      at: request.createdAt.toISOString(),
    };
    const evidence: StoredEvidence = { findingIds: [], commentIds: [], changes: 1, excerpts: [excerpt] };
    const suggestion = await tx.ruleSuggestion.create({
      data: {
        workspaceId,
        repositoryId: repo.id,
        source: "command",
        rule: final as Prisma.InputJsonValue,
        // Kept as long as the suggestion, unlike the request and its excerpt,
        // so it names no person, change or request wording.
        rationale: "Requested with /sentryward remember.",
        evidence: evidence as unknown as Prisma.InputJsonValue,
        model: drafted.response.model,
      },
    });
    await tx.rememberRequest.update({
      where: { id: request.id },
      data: { outcome: "drafted", reason: null, suggestionId: suggestion.id },
    });
    return { outcome: "drafted" as const, reason: null };
  });
}
