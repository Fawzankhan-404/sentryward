// An index scan rather than /\/+$/: a regex anchored at the end retries from
// every slash in a long run, so a user-supplied URL made of many slashes would
// take quadratic time.
export function trimTrailingSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "/") end--;
  return text.slice(0, end);
}
