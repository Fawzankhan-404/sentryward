import { env } from "../config/env.ts";
import type { ForgeConnection, Prisma, RememberRequest } from "../generated/prisma/client.ts";
import type { Resolve } from "../lib/hostSafety.ts";
import { prisma } from "../lib/prisma.ts";
import { ruleSchema, type Rule } from "../review/config/schema.ts";
import { REPLY_MARKER } from "../review/core/markers.ts";
import type { ForgeRef } from "../review/core/models.ts";
import { firstSentence, matchesDiscarded, repoLabel, type StoredEvidence } from "../review/learn/suggest.ts";
import { abortableGenerate, createGenerate, type ApiKeys, type Endpoint, type Generate, type ProviderBaseUrls } from "../review/llm/providers.ts";
import { draftRememberedRule } from "../review/llm/ruleSuggest.ts";
import { BRAND_FOOTER } from "../review/render/markdown.ts";
import { adapterForConnection, type Forge } from "../services/forge.ts";
import { llmCredentialsFor } from "../services/llm.ts";
import { auditedGenerate } from "../services/llmAudit.ts";
import { policyFor, type EffectivePolicy } from "../services/privacyPolicy.ts";
import type { LlmCredentials } from "./llmEndpoint.ts";
import { finishRemember } from "./rememberQueue.ts";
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
// The model's reason for declining is posted on the change.
const MAX_REASON_CHARS = 500;

export type RememberOutcome = "drafted" | "turned_off" | "declined" | "blocked" | "limited";

export const USAGE = "Use `/sentryward remember <convention>`, for example `/sentryward remember Never call the database from a controller.`";

export interface RunRememberDeps {
  adapterFor: (connection: ForgeConnection) => Forge;
  generateFor: (keys: ApiKeys, endpoint?: Endpoint, baseUrls?: ProviderBaseUrls) => Generate;
  credentialsFor: (workspaceId: string) => Promise<LlmCredentials>;
  policyFor: (workspaceId: string) => Promise<EffectivePolicy>;
  resolveHost?: Resolve;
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

// Posted on the forge, so it names no model, host or setting value.
export function rememberAnswer(outcome: RememberOutcome, detail: { rule?: Rule; reason?: string | null }): string {
  switch (outcome) {
    case "drafted": {
      const rule = detail.rule!;
      return [
        `Drafted the rule \`${rule.id}\` for an admin to review: ${firstSentence(rule.description)}.`,
        "",
        `It applies to reviews once approved on the [Rule suggestions](${suggestionsLink()}) page, where it can be edited first.`,
      ].join("\n");
    }
    case "turned_off":
      return "Rule suggestions are turned off for this workspace, so nothing was saved. A workspace admin can turn them on under Rule suggestions.";
    case "blocked":
      return "Rule suggestions are turned off by this workspace's privacy settings, so nothing was saved.";
    case "limited":
      return detail.reason ?? "Too many requests to remember a convention; try again later.";
    case "declined":
      return detail.reason ? `No rule was drafted: ${detail.reason}` : `No rule was drafted. ${USAGE}`;
  }
}

function withFooter(text: string, marker?: string): string {
  return [text, "", BRAND_FOOTER, REPLY_MARKER, ...(marker ? [marker] : [])].join("\n");
}

// The drafted rule as ruleSchema accepts it. A pattern RE2 refuses (or any
// other invalid optional part) is dropped rather than losing the request: the
// description still states the convention, and an admin can add a pattern.
function validRule(draft: Record<string, unknown>): Rule | null {
  const parsed = ruleSchema.safeParse(draft);
  if (parsed.success) return parsed.data;
  const { pattern: _pattern, good: _good, bad: _bad, paths: _paths, ...core } = draft;
  const retried = ruleSchema.safeParse(core);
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

async function decide(request: RememberRequest, outcome: RememberOutcome, reason?: string | null, db: Prisma.TransactionClient = prisma) {
  await db.rememberRequest.update({ where: { id: request.id }, data: { outcome, reason: reason ?? null } });
}

// Handles one request. The outcome is stored before the answer is posted, so
// a rerun after a crash (rememberQueue.ts recoverStaleRemembers) only posts
// the answer: it never calls the model or saves a suggestion twice. Anything
// thrown before then fails the request through the worker with nothing posted.
export async function runRemember(request: RememberRequest, deps: RunRememberDeps = defaultDeps, signal?: AbortSignal): Promise<void> {
  const repo = await loadRepo(request.repositoryId);
  if (!repo) throw new Error("The repository is no longer connected");
  // Queued before the repository was turned off.
  if (!repo.enabled) {
    await finishRemember(request.id, { status: "skipped", error: "The repository is disabled" });
    return;
  }
  const workspace = repo.connection.workspace;
  const repository = repoLabel(repo);

  let outcome = request.outcome as RememberOutcome | null;
  let reason: string | null | undefined = request.reason;
  let rule: Rule | undefined;
  if (outcome === "drafted" && request.suggestionId) {
    const saved = await prisma.ruleSuggestion.findUnique({ where: { id: request.suggestionId }, select: { rule: true } });
    rule = saved?.rule as Rule | undefined;
  }

  if (!outcome) {
    ({ outcome, reason, rule } = await draft(request, repo, workspace, repository, deps, signal));
  }

  signal?.throwIfAborted();
  // A suggestion an admin removed before the answer was posted still gets one.
  const text = outcome === "drafted" && !rule ? "Drafted a rule for an admin to review." : rememberAnswer(outcome, { rule, reason });
  const forge = deps.adapterFor(repo.connection);
  let replyId: string | null = null;
  let error: string | undefined;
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
    // The outcome stands (a suggestion may exist): only the answer is lost.
    console.error("[worker] could not answer remember request %s on %s#%d", request.id, repo.fullPath, request.number, err);
    error = `Could not post the answer: ${err instanceof Error ? err.message : String(err)}`;
  }
  await finishRemember(request.id, { status: "done", ...(replyId ? { replyId } : {}), ...(error ? { error } : {}) });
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
): Promise<{ outcome: RememberOutcome; reason?: string | null; rule?: Rule }> {
  const workspaceId = workspace.id;
  const settle = async (outcome: RememberOutcome, reason?: string | null) => {
    await decide(request, outcome, reason);
    return { outcome, reason };
  };

  if (!workspace.ruleSuggestionsEnabled) return settle("turned_off");
  if (!request.text.trim()) return settle("declined");

  const earlier = await prisma.rememberRequest.count({
    where: {
      repositoryId: request.repositoryId,
      number: request.number,
      id: { not: request.id },
      createdAt: { gte: new Date(request.createdAt.getTime() - REQUEST_WINDOW_MS), lte: request.createdAt },
    },
  });
  if (earlier >= MAX_REQUESTS_PER_CHANGE) {
    return settle("limited", `This change already asked to remember ${MAX_REQUESTS_PER_CHANGE} conventions today; try again tomorrow.`);
  }
  const pending = await prisma.ruleSuggestion.count({ where: { workspaceId, status: "pending", source: "command" } });
  if (pending >= MAX_PENDING_COMMAND_SUGGESTIONS) {
    return settle("limited", "This workspace has too many rules waiting for an admin; try again once some are reviewed.");
  }

  const policy = await deps.policyFor(workspaceId);
  const setup = await workspaceSuggestModel(workspaceId, workspace.reviewSettings, policy, deps);
  if ("blocked" in setup) {
    console.log("[worker] remember request %s blocked by its workspace's privacy policy: %s", request.id, setup.blocked);
    return settle("blocked");
  }
  const { config, llm, guard, fallbackModels } = setup;
  const known = await knownRules(prisma, workspaceId, workspace.reviewSettings);
  const base = auditedGenerate(deps.generateFor(llm.keys, llm.endpoint, llm.baseUrls), guard.target, {
    workspaceId,
    workspaceName: workspace.name,
    repositoryId: repo.id,
    repository,
    changeNumber: request.number,
  }, guard);
  const generate = signal ? abortableGenerate(base, signal) : base;
  const drafted = await draftRememberedRule(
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
  signal?.throwIfAborted();
  const reason = drafted.reason.slice(0, MAX_REASON_CHARS) || null;
  if (!drafted.rule) return settle("declined", reason);
  const rule = validRule(drafted.rule);
  if (!rule) return settle("declined", "the drafted rule was not valid. Try stating the convention more plainly.");
  if (matchesDiscarded(rule, known.allDiscarded)) {
    return settle("declined", "an admin already rejected a rule like this one.");
  }

  const saved = await prisma.$transaction(async (tx) => {
    // Suggestions may have been turned off during the model call, deleting
    // what they had stored. Read under a share lock, as the weekly run does:
    // turning them off updates this row first, so it either waits for this
    // commit and removes what it writes, or this sees it off.
    const [current] = await tx.$queryRaw<{ enabled: boolean; review_settings: unknown }[]>`
      SELECT rule_suggestions_enabled AS enabled, review_settings
      FROM workspaces WHERE id = ${workspaceId}::uuid FOR SHARE
    `;
    if (!current?.enabled) {
      await decide(request, "turned_off", null, tx);
      return null;
    }
    // Ids taken during the model call (an approval, another request) count too.
    const fresh = await knownRules(tx, workspaceId, current.review_settings);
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
        rationale: `Requested by @${request.actor} on ${repository}#${request.number} with /sentryward remember.${reason ? ` ${reason}` : ""}`,
        evidence: evidence as unknown as Prisma.InputJsonValue,
        model: drafted.response.model,
      },
    });
    await tx.rememberRequest.update({
      where: { id: request.id },
      data: { outcome: "drafted", reason: null, suggestionId: suggestion.id },
    });
    return final;
  });
  if (!saved) return { outcome: "turned_off" };
  return { outcome: "drafted", rule: saved };
}
