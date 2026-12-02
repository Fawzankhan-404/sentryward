import type { Prisma, RememberRequest } from "../generated/prisma/client.ts";
import { prisma } from "../lib/prisma.ts";
import { ForgeError } from "../review/forge/http.ts";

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
      WHERE status = 'queued' AND (next_attempt_at IS NULL OR next_attempt_at <= now())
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

// How long a reply that could not be posted waits before its next attempt
// (attempts = the failed claim's count). Without a wait the poll loop would
// claim it again at once and spend every attempt inside one outage or rate
// limit window. A forge rate limit waits longest; ForgeError carries no
// retry-after value to honour exactly.
const RETRY_BACKOFF_MS = [60_000, 5 * 60_000];
const RATE_LIMITED_RETRY_MS = 15 * 60_000;

export function rememberRetryDelayMs(attempts: number, err: unknown): number {
  if (err instanceof ForgeError && err.rateLimited) return RATE_LIMITED_RETRY_MS;
  return RETRY_BACKOFF_MS[Math.min(Math.max(attempts, 1), RETRY_BACKOFF_MS.length) - 1]!;
}

// The answer could not be posted: back to the queue while attempts remain, so
// a later claim posts it (the stored outcome means no second model call or
// suggestion), and done with the error once they run out.
export async function retryRemember(
  id: string,
  attempts: number,
  error: string,
  maxAttempts: number,
  cause?: unknown,
  now = new Date(),
): Promise<void> {
  if (attempts < maxAttempts) {
    await prisma.rememberRequest.updateMany({
      where: { id, status: "running", attempts },
      data: { status: "queued", error, lockedAt: null, nextAttemptAt: new Date(now.getTime() + rememberRetryDelayMs(attempts, cause)) },
    });
    return;
  }
  await finishRemember(id, { status: "done", error }, attempts);
}

// A worker that died mid-request: back to the queue, or failed once out of
// attempts. A rerun never drafts twice (the outcome is stored before the
// reply is posted), and a reply posted just before the crash is found by its
// marker and edited in place, in a thread or at the top level.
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
