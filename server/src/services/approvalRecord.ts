import { prisma } from "../lib/prisma.ts";

// What the last review of a change recorded about Sentryward's approval. Shared
// by skipped runs (worker/staleApproval.ts) and retarget webhooks
// (services/providers/retarget.ts), which both decide whether an approval
// standing on the forge is one a review settled for the change as it is now.
export interface LastReview {
  headSha: string | null;
  baseSha: string | null;
  result: unknown;
  publication: unknown;
}

// How many of the change's latest rows are looked through for one that counts.
// Past that, no record is found, which withdraws: the safe side.
const RECENT_ROWS = 10;

// The most recent published review of the change. A trial never published, so
// it never approved; `excludeJobId` leaves out the run asking. A failed review
// counts only when it recorded an approval decision (publishing ran, and its
// approval write may have failed too): that decision is newer than any approval
// before it. A failure before publishing (no publication) says nothing about
// the approval and must not hide the review that settled it.
export async function lastPublishedReview(repositoryId: string, number: number, excludeJobId?: string): Promise<LastReview | null> {
  const rows = await prisma.reviewJob.findMany({
    where: {
      repositoryId,
      number,
      status: { in: ["completed", "partial", "failed"] },
      ...(excludeJobId ? { id: { not: excludeJobId } } : {}),
      trial: false,
    },
    orderBy: { finishedAt: "desc" },
    take: RECENT_ROWS,
    select: { status: true, headSha: true, baseSha: true, result: true, publication: true },
  });
  const row = rows.find((candidate) => candidate.status !== "failed" || recordedApproval(candidate.publication));
  if (!row) return null;
  const { status: _status, ...last } = row;
  return last;
}

function recordedApproval(publication: unknown): boolean {
  return (publication as { approval?: unknown } | null)?.approval != null;
}

// Whether a review's publication shows it set the approval at its head: it
// approved (or found its approval already there), requested changes or
// withdrew. A refusal leaves whatever stood before, and "unchanged" without
// the recorded action (rows from before it was stored) could be any of them.
export function settledApproval(publication: unknown): boolean {
  const approval = (publication as { approval?: { action?: string; state?: string } } | null)?.approval;
  switch (approval?.state) {
    case "approved":
    case "changes_requested":
    case "withdrawn":
      return true;
    case "unchanged":
      return approval.action !== undefined;
    default:
      return false;
  }
}

// Whether a review decided against approval (withdraw or request changes),
// whatever became of the write.
export function decidedAgainst(publication: unknown): boolean {
  const action = (publication as { approval?: { action?: string } } | null)?.approval?.action;
  return action === "withdraw" || action === "request_changes";
}

// Whether the last review saw the base commit and target branch the change has
// now. Anything missing on either side counts as unverified, never as a match.
// A GitLab review also has to have seen the diff's start sha: it can move while
// the merge base and target branch stay the same, and its approvals are checked
// against it (forge/gitlab.ts).
export function sameReviewedTarget(
  last: Pick<LastReview, "baseSha" | "result">,
  current: { baseSha: string; baseRef?: string | undefined; startSha?: string | undefined },
): boolean {
  const change = (last.result as { change?: { baseRef?: unknown; provider?: unknown; startSha?: unknown } } | null)?.change;
  const sameStart =
    change?.provider !== "gitlab" ||
    (typeof change.startSha === "string" && current.startSha !== undefined && change.startSha === current.startSha);
  return (
    last.baseSha !== null &&
    last.baseSha === current.baseSha &&
    typeof change?.baseRef === "string" &&
    current.baseRef !== undefined &&
    change.baseRef === current.baseRef &&
    sameStart
  );
}
