import { prisma } from "../../src/lib/prisma.ts";

// Resolves once some session is queued on an advisory lock (a webhook delivery
// or a run waiting for the change's approval lock), so a test overlaps with the
// wait itself rather than with a fixed sleep.
export async function waitForLockWaiter(timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const [row] = await prisma.$queryRaw<{ waiting: bigint }[]>`SELECT count(*) AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
    if (row && row.waiting > 0n) return;
    if (Date.now() > deadline) throw new Error("No session started waiting for the lock");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// Resolves once some session is blocked on a row or table lock, so a race test
// can release a holder only after the other side reached the lock it holds.
export async function waitForRowLockWaiter(timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const [row] = await prisma.$queryRaw<{ waiting: number }[]>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (row && row.waiting > 0) return;
    if (Date.now() > deadline) throw new Error("No session started waiting on a lock");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
