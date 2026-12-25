/** Reads the lines around one place a report names, from the same approved targets the report was made from. */
import { basename } from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import type { Context } from './operations.ts';
import { withZip } from './packs.ts';
import { readRange, ReadRefusal, type ConfinedRoot, type ReadScope } from './reader.ts';
import { redactText } from './redact.ts';
import { credentialName } from '../workspace/credential-names.ts';

export type ExcerptInput = { targets: { scope: ReadScope; names: string[] }[]; target?: string; path: string; member?: string; line?: number };
export type Excerpt = {
  target: string; path: string; member: string; /** First line shown; 1 is the start of the file. */ from: number; line: number | null; lines: string[]; more: boolean;
  /** Why there is no text to show, or ''. */ note: string; /** Where the file is, for a person at this computer. */ file: string; archive: boolean;
};

const archives = /\.(?:jar(?:\.disabled)?|zip|mrpack)$/i, compiled = /\.(?:class|png|jpe?g|gif|ogg|wav|nbt|dat|mca|ttf|so|dll|sparkprofile)$/i;
const limits = { before: 12, after: 40, width: 400, member: 8 * 1024 * 1024, packed: 32 * 1024 * 1024, unpacked: 256 * 1024 * 1024, scan: 512 * 1024 * 1024 };
const window = (line: number | undefined) => { const from = Math.max(1, (line ?? 1) - limits.before); return { from, to: Math.max(from + limits.before, line ?? 1) + limits.after }; };
const show = (raw: Buffer, hide: boolean) => { const text = raw.subarray(0, limits.width * 4).toString('utf8').replace(/\r$/, '').replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '�').slice(0, limits.width); return hide ? redactText(text, limits.width) : text; };

/** The wanted lines, read in pieces, so a long log is not held whole. */
async function linesOf(size: number, read: (from: number, length: number) => Promise<Buffer>, line: number | undefined, hide: boolean, signal: AbortSignal): Promise<{ lines: string[]; more: boolean; binary: boolean }> {
  const { from, to } = window(line), lines: string[] = []; let number = 1, carry: Buffer = Buffer.alloc(0), skip = false;
  for (let position = 0; position < size;) {
    signal.throwIfAborted();
    const chunk = await read(position, Math.min(1024 * 1024, size - position)); if (!position && chunk.subarray(0, 8000).includes(0)) return { lines: [], more: false, binary: true };
    position += chunk.length; let start = 0;
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
      if (number >= from) lines.push(show(skip ? carry : Buffer.concat([carry, chunk.subarray(start, end)]), hide));
      carry = Buffer.alloc(0); skip = false; number++; start = end + 1; if (number > to) return { lines, more: position < size || start < chunk.length, binary: false };
    }
    // One endless line is kept only as far as it can be shown.
    if (!skip && number >= from) { carry = Buffer.concat([carry, chunk.subarray(start, start + limits.width * 4)]); skip = carry.length >= limits.width * 4; }
  }
  if (carry.length && number >= from) lines.push(show(carry, hide));
  return { lines, more: false, binary: false };
}

async function readAt(root: ConfinedRoot, input: ExcerptInput, signal: AbortSignal): Promise<Omit<Excerpt, 'target'>> {
  const whole = root.scope.file, rel = whole ? '' : input.path, member = whole ? input.member || (input.path && input.path !== basename(root.path) ? input.path : '') : input.member || '';
  for (const name of [rel, member]) if (credentialName(basename(name))) throw new ReadRefusal('credential', name);
  // A log holds names, addresses and paths of people; a source file is shown as it is.
  const hide = /(?:^|\/)(?:logs|crash-reports)\/|\.log(?:\.gz)?$|(?:^|\/)hs_err_pid/i.test(rel); if (hide) root.ask(rel);
  const base = { path: input.path, member: archives.test(whole ? root.path : rel) ? member : '', from: 1, line: input.line ?? null, lines: [] as string[], more: false, note: '' };
  if (archives.test(whole ? root.path : rel)) {
    const at = { ...base, file: whole ? root.path : `${root.path}/${rel}`, archive: true };
    if (!member) return { ...at, note: 'This is an archive. The report names no file inside it.' };
    if (compiled.test(member)) { await withZip(root, rel, async archive => { if (!archive.has(member)) throw new ReadRefusal('missing', member); }, signal); return { ...at, note: 'This entry is compiled or binary, so there is no text to show.' }; }
    const data = await withZip(root, rel, async archive => { if (!archive.has(member)) throw new ReadRefusal('missing', member); return await archive.read(member, limits.member); }, signal);
    const found = await linesOf(data.length, async (from, length) => data.subarray(from, from + length), input.line, hide, signal);
    return { ...at, from: window(input.line).from, lines: found.lines, more: found.more, note: found.binary ? 'This entry is not text.' : '' };
  }
  if (whole || await root.kind(rel, signal) === 'folder') { await root.identify(rel, signal); return { ...base, file: rel ? `${root.path}/${rel}` : root.path, archive: false, note: 'This is a folder or a single file without lines.' }; }
  if (compiled.test(rel)) { await root.identify(rel, signal); return { ...base, file: `${root.path}/${rel}`, archive: false, note: 'This file is not text.' }; }
  if (!input.path) throw new ReadRefusal('missing', input.path);
  const read = await root.stable(rel, async (handle, identity) => {
    if (/\.gz$/i.test(rel)) {
      if (identity.size > limits.packed) throw new ReadRefusal('too-large', rel);
      root.budget.charge(identity.size, rel);
      const data = await promisify(gunzip)(await readRange(handle, 0, identity.size, signal), { maxOutputLength: limits.unpacked }).catch(() => { throw new ReadRefusal('unreadable', rel, `${rel} is damaged or too large to unpack`); });
      return await linesOf(data.length, async (from, length) => data.subarray(from, from + length), input.line, hide, signal);
    }
    if (identity.size > limits.scan) throw new ReadRefusal('too-large', rel);
    root.budget.charge(identity.size, rel);
    return await linesOf(identity.size, (from, length) => readRange(handle, from, length, signal), input.line, hide, signal);
  }, signal);
  return { ...base, from: window(input.line).from, lines: read.value.lines, more: read.value.more, file: `${root.path}/${rel}`, archive: false, note: read.value.binary ? 'This file is not text.' : read.value.lines.length ? '' : 'The file is shorter now than when it was checked.' };
}

/** A place names its target by the label a report uses, so the named one is tried first and then the others. */
export async function sourceExcerpt({ open, signal }: Context, input: ExcerptInput): Promise<Excerpt> {
  const meant = (item: ExcerptInput['targets'][number]) => input.target && item.names.some(name => name === input.target || input.target!.startsWith(name + ' ')) ? 0 : 1;
  let refused: unknown = null;
  for (const item of input.targets.slice().sort((a, b) => meant(a) - meant(b))) {
    try { return { target: item.names[0] || '', ...await readAt(await open(item.scope), input, signal) }; }
    catch (error) {
      if (!(error instanceof ReadRefusal) || error.code === 'budget' || error.code === 'changed') throw error;
      if (!refused || refused instanceof ReadRefusal && refused.code === 'missing') refused = error;
    }
  }
  throw refused || new ReadRefusal('missing', input.path);
}
