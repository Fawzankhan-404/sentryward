import { env } from "../config/env.ts";
import type { ForgeConnection, Prisma, RememberRequest } from "../generated/prisma/client.ts";
import type { Resolve } from "../lib/hostSafety.ts";
import { prisma } from "../lib/prisma.ts";
import { ruleSchema, type Rule } from "../review/config/schema.ts";
import { REPLY_MARKER } from "../review/core/markers.ts";
import type { ForgeRef } from "../review/core/models.ts";
import { coversRule, matchesDiscarded, repoLabel, type StoredEvidence } from "../review/learn/suggest.ts";
import { abortableGenerate, createGenerate, type ApiKeys, type Endpoint, type Generate, type ProviderBaseUrls } from "../review/llm/providers.ts";
import { draftRememberedRule } from "../review/llm/ruleSuggest.ts";
import { BRAND_FOOTER } from "../review/render/markdown.ts";
import { adapterForConnection, type Forge } from "../services/forge.ts";
import { llmCredentialsFor } from "../services/llm.ts";
import { auditedGenerate } from "../services/llmAudit.ts";
import { policyFor, type EffectivePolicy } from "../services/privacyPolicy.ts";
import { CLOSE_CHECK_INTERVAL_MS, watchForClose } from "./closeWatch.ts";
import type { LlmCredentials } from "./llmEndpoint.ts";
import { finishRemember, retryRemember } from "./rememberQueue.ts";
import { knownRules, workspaceSuggestModel } from "./ruleSuggestions.ts";

// Drafts one "/sentryward remember <convention>" request into a pending rule
// suggestion for an admin (controllers/ruleSuggestions.controller.ts), then
// answers on the change. Nothing reaches a config layer from here.

// Requests per change in a day, counting earlier ones only, so the order they
// arrived in decides which are refused, however many workers run.
export const MAX_REQUESTS_PER_CHANGE = 5;
const REQUEST_WINDOW_MS = 24 * 60 * 60 * 1000;
// Pending suggestions from the command a workspace may hold: each one is an
// admin decision, and each request a model call.
export const MAX_PENDING_COMMAND_SUGGESTIONS = 20;
// The model's reason for declining, kept on the request (never posted).
const MAX_REASON_CHARS = 500;

export type RememberOutcome = "drafted" | "turned_off" | "declined" | "blocked" | "limited";

export const USAGE = "Use `/sentryward remember <convention>`, for example `/sentryward remember Never call the database from a controller.`";

// Why a request was limited. Stored as the reason and posted as is, so only
// these fixed sentences ever reach the change.
const LIMIT_REASONS = {
  change: `This change already asked to remember ${MAX_REQUESTS_PER_CHANGE} conventions today; try again tomorrow.`,
  pending: "This workspace has too many rules waiting for an admin; try again once some are reviewed.",
} as const;
const KNOWN_LIMIT_REASONS = new Set<string>(Object.values(LIMIT_REASONS));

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

// Marks a top-level answer as the one for this request, so a rerun edits it
// instead of posting another.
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
      return "Rule suggestions are turned off for this workspace, so nothing was saved. A workspace admin can turn them on under Rule suggestions.";
    case "blocked":
      return "This workspace's privacy settings do not allow the model rule suggestions are drafted with, so nothing was saved.";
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
// suggestions off is answered by forgetting the words: the row stays for the
// reply and its idempotency, the text does not.
async function decide(request: RememberRequest, outcome: RememberOutcome, reason?: string | null, db: Prisma.TransactionClient = prisma) {
  const updated = await db.rememberRequest.updateMany({
    where: { id: request.id, status: "running", attempts: request.attempts },
    data: { outcome, reason: reason ?? null, ...(outcome === "turned_off" ? { text: "" } : {}) },
  });
  if (updated.count === 0) throw new StaleRun();
}

// Whether this claim of the request may still go on: suggestions are on, and
// the row is still running under this claim with its text. Turning suggestions
// off blanks a running request's text (saveRuleSuggestionSettings), so
// turning them back on before the next check does not make it wanted again.
async function stillWanted(db: Prisma.TransactionClient, request: RememberRequest, workspaceId: string): Promise<boolean> {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT r.id FROM remember_requests r, workspaces w
    WHERE r.id = ${request.id}::uuid AND w.id = ${workspaceId}::uuid
      AND r.status::text = 'running' AND r.attempts = ${request.attempts}
      AND r.text <> '' AND w.rule_suggestions_enabled
  `;
  return rows.length > 0;
}

// Handles one request. The outcome is stored before the answer is posted, so
// a rerun (an answer that could not be posted, or a crash: see
// rememberQueue.ts) only posts the answer: it never calls the model or saves a
// suggestion twice. Anything thrown before then fails the request through the
// worker with nothing posted.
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
    ({ outcome, reason } = await draft(request, repo, workspace, repository, deps, signal));
  }

  // The last moment a timed-out run can stop: a forge call already in flight
  // takes no signal, so it cannot be recalled.
  signal?.throwIfAborted();
  const text = rememberAnswer(outcome, reason);
  const forge = deps.adapterFor(repo.connection);
  let replyId: string | null = null;
  try {
    if (request.threadId) {
      replyId = await forge.replyToThread({ project: repo.fullPath, number: request.number }, request.threadId, withFooter(text));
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
      const marker = rememberMarker(request.commentId);
      replyId = await forge.upsertComment(ref, marker, withFooter(text, marker));
    }
  } catch (err) {
    // The outcome stands (a suggestion may exist): only the answer is retried.
    console.error("[worker] could not answer remember request %s on %s#%d", request.id, repo.fullPath, request.number, err);
    const error = `Could not post the answer: ${err instanceof Error ? err.message : String(err)}`;
    await retryRemember(request.id, request.attempts, error, env.WORKER_MAX_ATTEMPTS);
    return;
  }
  await finishRemember(request.id, { status: "done", error: null, ...(replyId ? { replyId } : {}) }, request.attempts);
}

type RepoWithWorkspace = NonNullable<Awaited<ReturnType<typeof loadRepo>>>;
function loadRepo(id: string) {
  return prisma.repository.findUnique({ where: { id }, include: { connection: { include: { workspace: true } } } });
}

async function draft(
  request: RememberRequest,
  repo: RepoWithWorkspace,
  workspace: RepoWithWorkspace["connection"]["workspace"],
  repository: string,
  deps: RunRememberDeps,
  signal?: AbortSignal,
): Promise<{ outcome: RememberOutcome; reason?: string | null }> {
  const workspaceId = workspace.id;
  const settle = async (outcome: RememberOutcome, reason?: string | null, db: Prisma.TransactionClient = prisma) => {
    await decide(request, outcome, reason, db);
    return { outcome, reason };
  };

  if (!workspace.ruleSuggestionsEnabled) return settle("turned_off");
  if (!request.text.trim()) return settle("declined");

  // Compared in the database against this row's own timestamp, which has
  // microseconds a Date drops, and ordered by id on a tie, so of any two
  // requests exactly one counts the other.
  const [{ earlier }] = await prisma.$queryRaw<[{ earlier: number }]>`
    SELECT count(*)::int AS earlier
    FROM remember_requests r, remember_requests me
    WHERE me.id = ${request.id}::uuid
      AND r.repository_id = me.repository_id AND r.number = me.number
      AND r.created_at >= me.created_at - ${REQUEST_WINDOW_MS / 1000} * interval '1 second'
      AND (r.created_at, r.id) < (me.created_at, me.id)
  `;
  if (earlier >= MAX_REQUESTS_PER_CHANGE) return settle("limited", LIMIT_REASONS.change);
  // A fast path that saves a model call; the save counts again under lock.
  const pendingCommandSuggestions = (db: Prisma.TransactionClient) =>
    db.ruleSuggestion.count({ where: { workspaceId, status: "pending", source: "command" } });
  if ((await pendingCommandSuggestions(prisma)) >= MAX_PENDING_COMMAND_SUGGESTIONS) return settle("limited", LIMIT_REASONS.pending);

  const policy = await deps.policyFor(workspaceId);
  const setup = await workspaceSuggestModel(workspaceId, workspace.reviewSettings, policy, deps);
  if ("blocked" in setup) {
    console.log("[worker] remember request %s blocked by its workspace's privacy policy: %s", request.id, setup.blocked);
    return settle("blocked");
  }
  const { config, llm, guard, fallbackModels } = setup;
  const known = await knownRules(prisma, workspaceId, workspace.reviewSettings);

  // Suggestions may have been turned off since the first check. Checked again
  // now, the last moment before the request text is sent, and while the model
  // answers, aborting the call (fallbacks included) once it is not wanted.
  if (!(await stillWanted(prisma, request, workspaceId))) return settle("turned_off");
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
        existingRules: known.existingRules,
        discarded: known.discarded,
      },
      { ...config, llm: { ...config.llm, fallbackModels } },
    );
  } catch (err) {
    if (watch.signal.aborted && !signal?.aborted) return settle("turned_off");
    throw err;
  } finally {
    watch.stop();
  }
  signal?.throwIfAborted();
  const reason = drafted.reason.slice(0, MAX_REASON_CHARS) || null;
  if (!drafted.rule) return settle("declined", reason);
  const rule = validRule(drafted.rule);
  if (!rule) return settle("declined", "the drafted rule was not valid.");
  if (matchesDiscarded(rule, known.allDiscarded)) return settle("declined", DISCARDED_REASON);
  // The prompt asks the model to decline these; it may not.
  if (coversRule(rule, known.existingRules)) return settle("declined", COVERED_REASON);

  return prisma.$transaction(async (tx) => {
    // FOR NO KEY UPDATE, not FOR SHARE: share locks are compatible, so two
    // requests (or a request and the weekly run's save) could both read the
    // same ids and pending count and both insert. This one conflicts with
    // both, and with saving the settings, which updates this row before
    // deleting what suggestions stored: either that waits for this commit and
    // removes what it writes, or this sees it.
    const [current] = await tx.$queryRaw<{ enabled: boolean; review_settings: unknown }[]>`
      SELECT rule_suggestions_enabled AS enabled, review_settings
      FROM workspaces WHERE id = ${workspaceId}::uuid FOR NO KEY UPDATE
    `;
    // The request under this claim, as stillWanted reads it: a blank text
    // means suggestions were turned off during the model call, even if they
    // are on again now.
    const [row] = await tx.$queryRaw<{ status: string; attempts: number; text: string }[]>`
      SELECT status::text AS status, attempts, text FROM remember_requests WHERE id = ${request.id}::uuid FOR UPDATE
    `;
    if (!row || row.status !== "running" || row.attempts !== request.attempts) throw new StaleRun();
    if (!current?.enabled || row.text !== request.text) return settle("turned_off", null, tx);
    // Everything below may have changed during the model call: suggestions
    // created by other requests, a rule discarded or approved meanwhile.
    if ((await pendingCommandSuggestions(tx)) >= MAX_PENDING_COMMAND_SUGGESTIONS) return settle("limited", LIMIT_REASONS.pending, tx);
    const fresh = await knownRules(tx, workspaceId, current.review_settings);
    if (matchesDiscarded(rule, fresh.allDiscarded)) return settle("declined", DISCARDED_REASON, tx);
    if (coversRule(rule, fresh.existingRules)) return settle("declined", COVERED_REASON, tx);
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
      data: { outcome: "drafted", reason, suggestionId: suggestion.id },
    });
    return { outcome: "drafted" as const, reason };
  });
}
