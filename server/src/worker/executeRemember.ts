import type { RememberRequest } from "../generated/prisma/client.ts";
import { finishRemember } from "./rememberQueue.ts";
import { runRemember } from "./runRemember.ts";

// A request is a few queries, at most one short model call and one forge
// write, so like a thread reply (executeReply.ts) it needs only a bound that
// frees its slot if it hangs.
const MAX_REMEMBER_RUN_MS = 5 * 60 * 1000;
// How long a run that hit its bound gets to stop once aborted. The abort ends
// a model call at once and every later step checks it, so a run that is not
// stuck in a forge or database call settles well within this.
const ABORT_GRACE_MS = 30 * 1000;

const RUN_TIMEOUT = Symbol("run-timeout");

class RememberTimeout extends Error {
  override name = "RememberTimeout";
  constructor() {
    super("Remember request exceeded the maximum run time");
  }
}

// What the log may say about a failure: its class and status, never its
// message or other fields. A provider error keeps the request body (the
// convention, the file and the workspace's rules), and a Prisma validation
// error prints the arguments it was given.
function failureKind(err: unknown): string {
  if (!(err instanceof Error)) return typeof err;
  const { statusCode, code } = err as { statusCode?: unknown; code?: unknown };
  return [err.name, typeof statusCode === "number" ? `status ${statusCode}` : null, typeof code === "string" ? `code ${code}` : null]
    .filter(Boolean)
    .join(", ");
}

function after(ms: number): { done: Promise<typeof RUN_TIMEOUT>; clear: () => void } {
  let timer: NodeJS.Timeout | undefined;
  const done = new Promise<typeof RUN_TIMEOUT>((resolve) => {
    timer = setTimeout(() => resolve(RUN_TIMEOUT), ms);
    timer.unref();
  });
  return { done, clear: () => clearTimeout(timer) };
}

export async function executeRemember(
  request: RememberRequest,
  run: (request: RememberRequest, signal: AbortSignal) => Promise<void> = (r, signal) => runRemember(r, undefined, signal),
  maxRunMs = MAX_REMEMBER_RUN_MS,
  graceMs = ABORT_GRACE_MS,
): Promise<void> {
  const controller = new AbortController();
  const bound = after(maxRunMs);
  let grace: ReturnType<typeof after> | undefined;
  const running = run(request, controller.signal);
  try {
    if ((await Promise.race([running, bound.done])) === RUN_TIMEOUT) {
      // Stop the run and wait for it to settle before recording anything, so
      // it is not still saving a suggestion or posting an answer for a request
      // recorded as failed. A run that settled on its own outcome in the
      // meantime has finished the request itself. One that does not stop in
      // time is failed regardless; its writes are tied to this claim
      // (runRemember.ts decide and the save's row lock), so none lands after
      // that. A forge call already in flight cannot be recalled.
      controller.abort(new RememberTimeout());
      grace = after(graceMs);
      const settled = await Promise.race([running.then(() => "ok" as const), grace.done]);
      if (settled === "ok") {
        console.log(`[worker] handled remember request ${request.id} after its bound`);
        return;
      }
      throw new RememberTimeout();
    }
    console.log(`[worker] handled remember request ${request.id}`);
  } catch (err) {
    console.error(`[worker] remember request ${request.id} failed: ${failureKind(err)}`);
    // Stored by kind too: the row outlives its text (blanked when suggestions
    // are turned off), and a message could carry what the text held.
    await finishRemember(request.id, { status: "failed", error: failureKind(err) }, request.attempts).catch(
      (failErr) => console.error(`[worker] could not record failure for remember request ${request.id}: ${failureKind(failErr)}`),
    );
  } finally {
    bound.clear();
    grace?.clear();
    // A run left behind after its grace must not surface as an unhandled rejection.
    running.catch(() => undefined);
  }
}
