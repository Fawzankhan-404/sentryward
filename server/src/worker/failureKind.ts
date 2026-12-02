// What the log may say about a failure: its class and status, never its
// message or other fields. A provider error keeps the request body (a
// remember request's convention, the file and the workspace's rules), a
// Prisma validation error prints the arguments it was given, and a forge
// error's message is the forge's own text.
export function failureKind(err: unknown): string {
  if (!(err instanceof Error)) return typeof err;
  const { statusCode, status, code, rateLimited } = err as { statusCode?: unknown; status?: unknown; code?: unknown; rateLimited?: unknown };
  const httpStatus = typeof statusCode === "number" ? statusCode : typeof status === "number" ? status : null;
  // GitHub answers an exhausted rate limit with 403, as it does a refused
  // token (ForgeError.rateLimited), so the status alone cannot tell them apart.
  return [
    err.name,
    httpStatus !== null ? `status ${httpStatus}` : null,
    typeof code === "string" ? `code ${code}` : null,
    rateLimited === true ? "rate limited" : null,
  ]
    .filter(Boolean)
    .join(", ");
}
