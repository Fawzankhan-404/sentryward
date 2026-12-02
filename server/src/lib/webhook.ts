import { createHash, timingSafeEqual } from "node:crypto";
import type { IgnoreReason } from "../generated/prisma/client.ts";
import { normalizeFocus } from "../review/core/models.ts";
import { HttpError } from "./httpError.ts";

// "/sentryward review" at the start of any line of a comment.
export const REVIEW_COMMAND = /^\/sentryward\s+review\b/im;

// "/sentryward review [deep] focus [on][:] <area>": the rest of that one line,
// only after the keyword, so other words after "review" are not taken as a
// focus. "on" is only the connective when a space, colon or the line end
// follows it: "focus on-call paging" and "focus only the db" keep their first word.
const REVIEW_FOCUS =
  /^\/sentryward\s+review\b(?:[ \t]+deep\b(?!-))?[ \t]+focus\b(?:[ \t]+on(?=[ \t:]|$))?[ \t]*:?[ \t]*(.*)$/im;

// "/sentryward review deep": a deep review (review.deep) for this run only.
// Only right after "review", so "review focus on deep links" is not one, and
// not before a hyphen, so "review deep-dive into auth" (a costly misreading:
// every specialist pass) is not one either. "deep." still is.
const REVIEW_DEEP = /^\/sentryward\s+review\b[ \t]+deep\b(?!-)/im;

// What a "/sentryward review" comment asks for beyond a review.
export function parseReviewCommand(body: string): { focus: string | null; deep: boolean } {
  return { focus: normalizeFocus(REVIEW_FOCUS.exec(body)?.[1]), deep: REVIEW_DEEP.test(body) };
}

// Postgres text cannot hold NUL, so a body or path carrying one would be
// refused on every redelivery. It means nothing to a reader either.
export function withoutNul(text: string): string {
  return text.replaceAll("\u0000", "");
}

// "/sentryward remember <convention>" at the start of any line of a comment,
// on the change or on a diff line. Both words on that line, and the command
// ends at whitespace, a colon or comma ("remember: <convention>"), or the end
// of the comment: not "rememberx", nor "remember-me" or "remember.this", which
// `\b` would take with "-me" or ".this" as the convention.
export const REMEMBER_COMMAND = /^\/sentryward[ \t]+remember(?=[\s:,]|$)/im;
// Same cap as a rule's description (review/config/schema.ts ruleSchema).
export const MAX_REMEMBER_CHARS = 1000;

// What follows the command: the rest of its line and every line after it, as a
// convention can take a few lines to state. Null when the comment has no
// command; "" when it has nothing after it, so the bot can answer with usage.
export function parseRememberCommand(body: string): string | null {
  const match = REMEMBER_COMMAND.exec(body);
  if (!match) return null;
  // One colon or comma right after the command only separates it from the
  // convention, so it is not part of the text.
  const rest = body.slice(match.index + match[0].length).replace(/^[:,]/, "");
  return capChars(rest.trim(), MAX_REMEMBER_CHARS).trim();
}

// `slice` counts UTF-16 code units, so a cut can land between the halves of a
// surrogate pair (an emoji, say); the lone high half is dropped with it.
function capChars(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

// "/sentryward ignore <reason> [note]" at the start of any line of a reply on a
// finding's thread; the rest of that line is the note.
const IGNORE_COMMAND = /^\/sentryward\s+ignore\b[ \t]*(\S*)[ \t]*(.*)$/im;

const IGNORE_REASONS: Record<string, IgnoreReason> = {
  "false-positive": "false_positive",
  intentional: "intentional",
};

// Same cap as a note typed in the dashboard (schemas/findings.schema.ts).
const MAX_NOTE = 1000;

export type ParsedReply =
  | { kind: "ignore"; reason: IgnoreReason | null; note: string | null }
  | { kind: "question" };

// What a reply on a finding's thread asks for. Anything that is not an ignore
// command is a question. A reason that is not understood keeps kind "ignore"
// with a null reason, so the bot answers with usage instead of guessing.
export function parseReply(body: string): ParsedReply {
  const match = IGNORE_COMMAND.exec(body);
  if (!match) return { kind: "question" };
  const reason = IGNORE_REASONS[match[1]!.toLowerCase()] ?? null;
  const note = match[2]!.trim().slice(0, MAX_NOTE);
  return { kind: "ignore", reason, note: note || null };
}

// Equal-length digests so the comparison takes the same time whatever the input.
export function safeEqual(a: string, b: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

export function parseJson<T>(raw: Buffer): T {
  try {
    return JSON.parse(raw.toString("utf8")) as T;
  } catch {
    throw new HttpError(400, "Body is not JSON");
  }
}
