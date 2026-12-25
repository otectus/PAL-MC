/** The readable diff and the review limits shared by every reviewed edit. Writing files belongs to broker/workspace/changes.ts alone. */
export const proposalLimits = { reviewBytes: 64 * 1024, diffLines: 1500 };

/** A complete unified-style diff by line. Operations too large for the review surface are refused. */
export function lineDiff(before: string, after: string, name: string) {
  const a = before ? before.split('\n') : [], b = after.split('\n');
  if (a.length > proposalLimits.diffLines || b.length > proposalLimits.diffLines) throw new Error(`This edit is too large to review completely (limit: ${proposalLimits.diffLines} lines)`);
  const lcs = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const lines: string[] = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { lines.push(' ' + a[i]); i++; j++; }
    // Removals come before additions, as in a unified diff.
    else if (i < a.length && (j === b.length || lcs[i + 1][j] >= lcs[i][j + 1])) { lines.push('-' + a[i]); i++; }
    else { lines.push('+' + b[j]); j++; }
  }
  // Unchanged stretches longer than six lines are folded to keep the review readable.
  const folded: string[] = [];
  for (let start = 0; start < lines.length;) {
    if (!lines[start].startsWith(' ')) { folded.push(lines[start++]); continue; }
    let end = start; while (end < lines.length && lines[end].startsWith(' ')) end++;
    if (end - start > 6) folded.push(...lines.slice(start, start + 2), `@@ ${end - start - 4} unchanged lines @@`, ...lines.slice(end - 2, end));
    else folded.push(...lines.slice(start, end));
    start = end;
  }
  const diff = [`--- ${name}`, `+++ ${name}`, ...folded].join('\n');
  if (Buffer.byteLength(diff) > proposalLimits.reviewBytes) throw new Error('This edit is too large to review completely (limit: 64 KB of diff)');
  return diff;
}

