import { randomUUID } from "node:crypto";
import { holdChangeLock, type HeldLock } from "../../lib/changeLock.ts";
import { ApprovalWriteError, ForgeError } from "../../review/forge/http.ts";
import type { ForgeAdapter, ForgePublisher } from "../../review/forge/types.ts";
import { lastPublishedReview, sameReviewedTarget, settledApproval } from "../approvalRecord.ts";
import type { RepoWithConnection, WebhookOutcome } from "./types.ts";

// How long a delivery waits for a run that is writing its approval, and how
// long it may hold the lock itself (two forge reads and a withdrawal).
const RETARGET_LOCK_WAIT_MS = 8_000;
const RETARGET_LOCK_MS = 30_000;

const RETARGET_BODY =
  "Sentryward withdrew this approval: the target branch was changed since it was given. Rerun the review to decide on an approval.";

// A retarget queues no review (trigger settings say nothing about it), but an
// approval given for the old target would go on counting for a target no review
// checked, so Sentryward's own approval is withdrawn here, whether or not
// automatic reviews are on. No config is resolved: withdrawing only touches an
// approval Sentryward gave, which it only did while approval was managed. A
// request for changes stays: it is no less right on another target. A forge
// failure fails the delivery, which can be redelivered, rather than leaving the
// approval standing behind a success.
//
// A delivery can arrive late (a redelivery, or one GitLab or GitHub held back)
// after a review already settled the approval for the new target. So the
// change is read as it stands now and the approval kept when the last review
// recorded a decision at that very head, base commit and target branch: an
// approval then is that review's, not one given before the retarget. This also
// makes the handler idempotent: a repeated delivery with nothing new withdraws
// again, which the forge reports as unchanged.
//
// Failures are logged with the forge's delivery id, Sentryward's own
// repository id and a code from failureCode: never the repository path, the
// change number or the error itself, which can carry forge response text, as
// log readers need not have access to a private repository.
export async function withdrawOnRetarget(
  forge: Pick<ForgePublisher, "setApproval"> & Pick<ForgeAdapter, "getChangeHead">,
  repo: RepoWithConnection,
  number: number,
  deliveryId: string = randomUUID(),
): Promise<WebhookOutcome> {
  // The check and the withdrawal are one step against approval publication: a
  // review of the new target could otherwise approve and store its record
  // between them, and the withdrawal would remove that fresh approval. A run
  // holds the same lock from its approval write until its job is stored
  // (worker/runJob.ts), so here either its record is already readable (and
  // keeps the approval) or its approval is not written yet (and its own
  // checks of the target run after this withdrawal). The wait is bounded so
  // the delivery is answered in time; one that times out fails, to be
  // redelivered.
  let lock: HeldLock;
  try {
    lock = await holdChangeLock("approval", repo.id, number, { timeoutMs: RETARGET_LOCK_MS, waitMs: RETARGET_LOCK_WAIT_MS });
  } catch (err) {
    console.error("[webhook] retarget: could not lock the change (delivery %s, repository %s): %s", deliveryId, repo.id, lockFailure(err));
    return { status: 500, body: { outcome: "failed" } };
  }
  try {
    if (await settledForCurrentTarget(forge, repo, number, deliveryId)) return { body: { outcome: "approval_current" } };
    try {
      // Withdrawing reads the change by project and number only; the shas are
      // not known from the delivery and not needed.
      const outcome = await forge.setApproval(
        { provider: repo.provider, host: repo.host, project: repo.fullPath, number, baseSha: "", startSha: "", headSha: "" },
        { action: "withdraw", approvalsOnly: true, body: RETARGET_BODY },
      );
      return { body: { outcome: outcome.state === "withdrawn" ? "approval_withdrawn" : "ignored" } };
    } catch (err) {
      console.error("[webhook] retarget: could not withdraw the approval (delivery %s, repository %s): %s", deliveryId, repo.id, failureCode(err));
      return { status: 500, body: { outcome: "failed" } };
    }
  } finally {
    await lock.release();
  }
}

// Whether the last published review decided the approval for the change as the
// forge shows it now. A head GitLab has not diffed yet, a target the forge does
// not name, or a failed read counts as unverified: the approval is withdrawn.
async function settledForCurrentTarget(
  forge: Pick<ForgeAdapter, "getChangeHead">,
  repo: RepoWithConnection,
  number: number,
  deliveryId: string,
): Promise<boolean> {
  try {
    const head = await forge.getChangeHead(repo.fullPath, number);
    if (head.liveHeadSha !== undefined && head.liveHeadSha !== head.headSha) return false;
    const last = await lastPublishedReview(repo.id, number);
    return (
      last !== null &&
      last.headSha === head.headSha &&
      sameReviewedTarget(last, { baseSha: head.baseSha, baseRef: head.baseRef, startSha: head.startSha }) &&
      settledApproval(last.publication)
    );
  } catch (err) {
    console.error("[webhook] retarget: could not read the change, withdrawing (delivery %s, repository %s): %s", deliveryId, repo.id, failureCode(err));
    return false;
  }
}

// What a retarget failure is logged as: a fixed set of codes, so no forge text
// reaches the log.
function failureCode(err: unknown): string {
  if (err instanceof ApprovalWriteError) return "approval_write";
  if (err instanceof ForgeError) return err.status > 0 ? `forge_${err.status}` : "forge_unreachable";
  return "unexpected";
}

// A lock not taken in time (lock_timeout, SQLSTATE 55P03) or any other
// database failure.
function lockFailure(err: unknown): string {
  return /55P03|lock timeout/i.test(err instanceof Error ? err.message : "") ? "lock_timeout" : "lock_unavailable";
}
