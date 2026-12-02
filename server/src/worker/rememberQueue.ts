import type { Prisma, RememberRequest } from "../generated/prisma/client.ts";
import { prisma } from "../lib/prisma.ts";

// "/sentryward remember" requests (worker/runRemember.ts), claimed like thread
// replies (replyQueue.ts): SKIP LOCKED so several workers never take one
// request twice. Requests are rare and small, so there is no per-workspace limit.
// The row is read after the claim commits, so it is only returned while it is
// still this claim's (running, with the attempt count the claim set): a worker
// trusts request.attempts to prove its claim, and recovery or another worker
// could have moved the row on in between.
export async function claimNextRemember(): Promise<RememberRequest | null> {
  const rows = await prisma.$queryRaw<{ id: string; attempts: number }[]>`
    UPDATE remember_requests
    SET status = 'running', locked_at = now(), attempts = attempts + 1
    WHERE id = (
      SELECT id FROM remember_requests
      WHERE status = 'queued'
      ORDER BY created_at
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    RETURNING id, attempts
  `;
  const claimed = rows[0];
  if (!claimed) return null;
  return prisma.rememberRequest.findFirst({ where: { id: claimed.id, status: "running", attempts: claimed.attempts } });
}

export interface FinishRememberInput {
  status: "done" | "skipped" | "failed";
  replyId?: string;
  error?: string | null;
}

// Only a running request is finished, so a run that outlived its bound (and
// was failed) cannot overwrite that. `attempts` (the claim's count) narrows it
// to that one claim: a stale run cannot finish the rerun that followed it.
export async function finishRemember(
  id: string,
  input: FinishRememberInput,
  attempts?: number,
  db: Prisma.TransactionClient = prisma,
): Promise<void> {
  await db.rememberRequest.updateMany({
    where: { id, status: "running", ...(attempts !== undefined ? { attempts } : {}) },
    data: { ...input, lockedAt: null, finishedAt: new Date() },
  });
}

// The answer could not be posted: back to the queue while attempts remain, so
// the next claim posts it (the stored outcome means no second model call or
// suggestion), and done with the error once they run out.
export async function retryRemember(id: string, attempts: number, error: string, maxAttempts: number): Promise<void> {
  if (attempts < maxAttempts) {
    await prisma.rememberRequest.updateMany({
      where: { id, status: "running", attempts },
      data: { status: "queued", error, lockedAt: null },
    });
    return;
  }
  await finishRemember(id, { status: "done", error }, attempts);
}

// A worker that died mid-request: back to the queue, or failed once out of
// attempts. A rerun never drafts twice (the outcome is stored before the
// reply is posted), but a reply posted just before the crash may be posted
// again on a thread; a top-level reply is edited in place.
export async function recoverStaleRemembers(lockTimeoutMs: number, maxAttempts: number): Promise<number> {
  const cutoff = new Date(Date.now() - lockTimeoutMs);
  const [requeued, failed] = await prisma.$transaction([
    prisma.rememberRequest.updateMany({
      where: { status: "running", lockedAt: { lt: cutoff }, attempts: { lt: maxAttempts } },
      data: { status: "queued", lockedAt: null },
    }),
    prisma.rememberRequest.updateMany({
      where: { status: "running", lockedAt: { lt: cutoff }, attempts: { gte: maxAttempts } },
      data: { status: "failed", error: "Worker stopped responding", lockedAt: null, finishedAt: new Date() },
    }),
  ]);
  return requeued.count + failed.count;
}
