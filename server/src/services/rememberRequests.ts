import { lockChange } from "../lib/changeLock.ts";
import { prisma } from "../lib/prisma.ts";
import { parseRememberCommand, withoutNul } from "../lib/webhook.ts";
import { markersIn, REPLY_MARKER } from "../review/core/markers.ts";
import { ruleHistoryCutoff } from "../worker/retention.ts";
import { policyFor } from "./privacyPolicy.ts";
import type { RepoWithConnection, WebhookOutcome } from "./providers/types.ts";
import { authoredAt } from "./reviewComments.ts";

// "/sentryward remember <convention>" comments, queued for the worker to draft
// into a rule suggestion (worker/runRemember.ts). What can be decided without
// a model is decided here, under the locks that make it hold, and stored as
// the row's outcome: suggestions off, an excluded reviewer, or the per-change
// limit. Those rows keep no text, and the worker only posts the fixed answer
// for the outcome recorded with them.

// Requests per change in a day, decided as they arrive (one at a time per
// change, under a lock), so the order they arrived in decides which are
// refused, however many deliveries race. Every request admitted for drafting
// counts, whatever the worker later decides (a decline, the pending limit,
// suggestions turned off meanwhile), as each may have cost a model call. One
// intake refused (turned off, excluded or limited) does not: an excluded
// reviewer must not use up the change's. Counted by when it was admitted, not
// by the forge's comment time, so a delivery arriving days after its comment
// still counts; the window is measured on the same (app) clock that stamps
// admitted_at, so drift between it and the database's cannot shift it.
export const MAX_REQUESTS_PER_CHANGE = 5;
export const REQUEST_WINDOW_MS = 24 * 60 * 60 * 1000;

// Why a request was limited. Stored as the reason and posted as is, so only
// these fixed sentences ever reach the change.
export const LIMIT_REASONS = {
  change: `This change already asked to remember ${MAX_REQUESTS_PER_CHANGE} conventions today; try again tomorrow.`,
  pending: "This workspace has too many rules waiting for an admin; try again once some are reviewed.",
} as const;

export interface RememberRequestInput {
  repo: RepoWithConnection;
  number: number;
  commentId: string;
  // The diff thread the command was posted in, answered in that thread; absent
  // for a comment on the change itself.
  threadId?: string;
  file?: string;
  actor: string | undefined;
  body: string;
  // Whether the login is Sentryward's own. Only meaningful where the
  // connection posts as an account of its own; markers cover the rest.
  isSelf: boolean;
  // When the forge says the comment was written: a redelivery can come long
  // after, past the retention period that would have deleted the request.
  createdAt?: string | null;
  // Whether the author may push: only they may ask for a team rule, as only
  // they may start a review. Asked last, as it may cost a forge call.
  allowed: () => Promise<boolean>;
}

// Records the request, or says why not. An outsider gets no reply, as for
// "/sentryward review": answering would let anyone make the bot post.
export async function recordRememberRequest(input: RememberRequestInput): Promise<WebhookOutcome> {
  const { repo, number, commentId, actor } = input;
  // NUL would make the insert fail on every redelivery (withoutNul).
  const body = withoutNul(input.body);
  const text = parseRememberCommand(body);
  if (text === null) return { body: { outcome: "ignored" } };
  // Never act on its own comments: its replies quote the command.
  if (!actor || input.isSelf || actor.endsWith("[bot]") || body.includes(REPLY_MARKER) || markersIn(body).length > 0) {
    return { body: { outcome: "ignored" } };
  }
  if (!(await input.allowed())) return { body: { outcome: "not_allowed" } };
  // A comment already past the retention period (a redelivery of one whose
  // request retention deleted, say) is not taken: storing it would bring back
  // words the policy removed, and nothing is left to show it was handled.
  const now = new Date();
  const createdAt = authoredAt(input.createdAt, now);
  const policy = await policyFor(repo.connection.workspaceId);
  if (createdAt < ruleHistoryCutoff(policy.retentionDays, now)) return { body: { outcome: "skipped" } };
  const created = await prisma.$transaction(async (tx) => {
    // Under a share lock on the workspace row: turning suggestions off (or
    // excluding a reviewer) updates it before blanking the stored requests,
    // so either that waits for this insert and removes its text, or this sees
    // the new settings. FOR KEY SHARE would not conflict with that update.
    const [workspace] = await tx.$queryRaw<{ enabled: boolean; excluded: string[] }[]>`
      SELECT rule_suggestions_enabled AS enabled, rule_suggestions_excluded_reviewers AS excluded
      FROM workspaces
      WHERE id = ${repo.connection.workspaceId}::uuid
      FOR SHARE
    `;
    const excluded = workspace?.excluded.some((login) => login.toLowerCase() === actor.toLowerCase()) ?? false;
    // One request per change at a time, held to commit, so each counts every
    // earlier one: counting committed rows from the worker could miss one
    // inserted, but not yet committed, by a delivery that started first.
    await lockChange(tx, "remember", repo.id, number);
    const [{ recent }] = await tx.$queryRaw<[{ recent: number }]>`
      SELECT count(*)::int AS recent FROM remember_requests
      WHERE repository_id = ${repo.id}::uuid AND number = ${number}
        AND admitted_at >= ${now}::timestamptz - ${REQUEST_WINDOW_MS / 1000} * interval '1 second'
    `;
    const decided = !workspace?.enabled
      ? { outcome: "turned_off" }
      : excluded
        ? { outcome: "excluded" }
        : recent >= MAX_REQUESTS_PER_CHANGE
          ? { outcome: "limited", reason: LIMIT_REASONS.change }
          : null;
    // One row per forge comment: a redelivery inserts nothing while this row
    // lasts. Turning suggestions off, and retention, blank it rather than
    // delete it; it is deleted only past the longest history window, and the
    // check above refuses anything that old.
    return tx.rememberRequest.createMany({
      data: [
        {
          repositoryId: repo.id,
          number,
          commentId,
          threadId: input.threadId ?? null,
          file: input.file ? withoutNul(input.file) : null,
          actor,
          text: decided ? "" : text,
          createdAt,
          admittedAt: decided ? null : now,
          ...(decided ?? {}),
        },
      ],
      skipDuplicates: true,
    });
  });
  return { body: { outcome: created.count ? "remember_queued" : "duplicate" } };
}
