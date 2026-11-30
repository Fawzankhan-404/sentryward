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
