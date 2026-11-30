import { prisma } from "../lib/prisma.ts";
import { parseRememberCommand } from "../lib/webhook.ts";
import { markersIn, REPLY_MARKER } from "../review/core/markers.ts";
import type { RepoWithConnection, WebhookOutcome } from "./providers/types.ts";

// "/sentryward remember <convention>" comments, queued for the worker to draft
// into a rule suggestion (worker/runRemember.ts). Whether the workspace takes
// suggestions, and how many it has taken, is decided there, so the reply can
// say why nothing was drafted and the webhook answers quickly.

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
  // Whether the author may push: only they may ask for a team rule, as only
  // they may start a review. Asked last, as it may cost a forge call.
  allowed: () => Promise<boolean>;
}

// Records the request, or says why not. An outsider gets no reply, as for
// "/sentryward review": answering would let anyone make the bot post.
export async function recordRememberRequest(input: RememberRequestInput): Promise<WebhookOutcome> {
  const { repo, number, commentId, actor, body } = input;
  const text = parseRememberCommand(body);
  if (text === null) return { body: { outcome: "ignored" } };
  // Never act on its own comments: its replies quote the command.
  if (!actor || input.isSelf || actor.endsWith("[bot]") || body.includes(REPLY_MARKER) || markersIn(body).length > 0) {
    return { body: { outcome: "ignored" } };
  }
  if (!(await input.allowed())) return { body: { outcome: "not_allowed" } };
  // One row per forge comment: a redelivery inserts nothing.
  const created = await prisma.rememberRequest.createMany({
    data: [
      {
        repositoryId: repo.id,
        number,
        commentId,
        threadId: input.threadId ?? null,
        file: input.file ?? null,
        actor,
        text,
      },
    ],
    skipDuplicates: true,
  });
  return { body: { outcome: created.count ? "remember_queued" : "duplicate" } };
}
