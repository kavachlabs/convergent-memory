/** Minimal unified diff (single hunk around the changed region). Enough for a PR body. */
export function unifiedDiff(path: string, before: string, after: string, context = 3): string {
  if (before === after) return "";
  const a = before.split("\n");
  const b = after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const from = Math.max(0, start - context);
  const toA = Math.min(a.length, endA + context);
  const toB = Math.min(b.length, endB + context);
  const lines: string[] = [];
  for (let i = from; i < start; i++) lines.push(" " + a[i]);
  for (let i = start; i < endA; i++) lines.push("-" + a[i]);
  for (let i = start; i < endB; i++) lines.push("+" + b[i]);
  for (let i = endA; i < toA; i++) lines.push(" " + a[i]);
  void toB;
  const la = toA - from;
  const lb = toB - from;
  return [`--- a/${path}`, `+++ b/${path}`, `@@ -${from + 1},${la} +${from + 1},${lb} @@`, ...lines].join("\n");
}
