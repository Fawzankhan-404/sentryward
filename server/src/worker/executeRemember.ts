import type { RememberRequest } from "../generated/prisma/client.ts";
import { finishRemember } from "./rememberQueue.ts";
import { runRemember } from "./runRemember.ts";

// A request is a few queries, at most one short model call and one forge
// write, so like a thread reply (executeReply.ts) it needs only a bound that
// frees its slot if it hangs.
const MAX_REMEMBER_RUN_MS = 5 * 60 * 1000;

const RUN_TIMEOUT = Symbol("run-timeout");

export async function executeRemember(
  request: RememberRequest,
  run: (request: RememberRequest, signal: AbortSignal) => Promise<void> = (r, signal) => runRemember(r, undefined, signal),
  maxRunMs = MAX_REMEMBER_RUN_MS,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const controller = new AbortController();
  const timeout = new Promise<typeof RUN_TIMEOUT>((resolve) => {
    timer = setTimeout(() => resolve(RUN_TIMEOUT), maxRunMs);
    timer.unref();
  });
  try {
    const outcome = await Promise.race([run(request, controller.signal), timeout]);
    if (outcome === RUN_TIMEOUT) {
      // The run goes on in the background; the signal stops it before it
      // saves a suggestion or posts an answer for a request recorded as failed.
      controller.abort(new Error("Remember request exceeded the maximum run time"));
      throw new Error("Remember request exceeded the maximum run time");
    }
    console.log(`[worker] handled remember request ${request.id}`);
  } catch (err) {
    console.error(`[worker] remember request ${request.id} failed`, err);
    await finishRemember(request.id, { status: "failed", error: err instanceof Error ? err.message : String(err) }).catch(
      (failErr) => console.error(`[worker] could not record failure for remember request ${request.id}`, failErr),
    );
  } finally {
    clearTimeout(timer);
  }
}
