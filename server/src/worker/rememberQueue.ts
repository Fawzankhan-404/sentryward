import type { Prisma, RememberRequest } from "../generated/prisma/client.ts";
import { prisma } from "../lib/prisma.ts";

// "/sentryward remember" requests (worker/runRemember.ts), claimed like thread
// replies (replyQueue.ts): SKIP LOCKED so several workers never take one
// request twice. Requests are rare and small, so there is no per-workspace limit.
export async function claimNextRemember(): Promise<RememberRequest | null> {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    UPDATE remember_requests
    SET status = 'running', locked_at = now(), attempts = attempts + 1
    WHERE id = (
      SELECT id FROM remember_requests
      WHERE status = 'queued'
      ORDER BY created_at
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    RETURNING id
  `;
  const claimed = rows[0];
  return claimed ? prisma.rememberRequest.findUnique({ where: { id: claimed.id } }) : null;
}

export interface FinishRememberInput {
  status: "done" | "skipped" | "failed";
  replyId?: string;
  error?: string;
}

// Only a running request is finished, so a run that outlived its bound (and
// was failed) cannot overwrite that.
export async function finishRemember(id: string, input: FinishRememberInput, db: Prisma.TransactionClient = prisma): Promise<void> {
  await db.rememberRequest.updateMany({
    where: { id, status: "running" },
    data: { ...input, lockedAt: null, finishedAt: new Date() },
  });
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
