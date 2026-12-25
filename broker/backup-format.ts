/**
 * The backup's files. `profile.json` holds the small parts; conversations and messages are written as numbered
 * chunks of JSON lines, each with its own size, row count and SHA-256 in the manifest. The writer and the reader
 * share these limits, and a backup counts as made only after the reader has accepted it.
 */
import { createHash } from 'node:crypto';
import { constants, lstatSync } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { privateDir } from './paths.ts';

export const backupLimits = { profileBytes: 128 * 1024 * 1024, sessions: 100_000, messages: 1_000_000, messageChars: 32 * 1024 * 1024, chunkBytes: 8 * 1024 * 1024, lineBytes: 200 * 1024 * 1024, recordBytes: 64 * 1024 * 1024 * 1024, manifestBytes: 16 * 1024 * 1024 };
export type Chunk = { name: string; kind: 'sessions' | 'messages'; rows: number; bytes: number; sha256: string };
const mebibytes = (bytes: number) => `${Math.floor(bytes / 1024 / 1024).toLocaleString('en-US')} MiB`;
export const tooLarge = (message: string) => Object.assign(new Error(message), { code: 'BACKUP_TOO_LARGE' });
export const privateFile = (path: string) => { const info = lstatSync(path); if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw new Error('Recovery file must be owned by you and private'); };
export async function fileDigest(path: string, signal?: AbortSignal) {
  const hash = createHash('sha256'), file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { const buffer = Buffer.allocUnsafe(1024 * 1024); for (;;) { signal?.throwIfAborted(); const { bytesRead } = await file.read(buffer, 0, buffer.length, null); if (!bytesRead) break; hash.update(buffer.subarray(0, bytesRead)); } } finally { await file.close(); }
  return hash.digest('hex');
}
export async function writePrivate(path: string, data: string | Buffer) { const file = await open(path, 'wx', 0o600); try { await file.writeFile(data); await file.sync(); } finally { await file.close(); } }

/** Writes rows as bounded chunks, giving the broker a turn after each one. */
export async function writeChunks(directory: string, kind: Chunk['kind'], rows: Iterable<string>, options: { signal?: AbortSignal; limit: number; total: { bytes: number }; progress?: (rows: number) => void }): Promise<Chunk[]> {
  privateDir(join(directory, 'records'));
  const chunks: Chunk[] = []; let lines: string[] = [], bytes = 0, count = 0;
  const flush = async () => {
    options.signal?.throwIfAborted(); if (!lines.length) return;
    const data = Buffer.from(lines.join('\n') + '\n'), name = `${kind}-${String(chunks.length + 1).padStart(5, '0')}.jsonl`;
    options.total.bytes += data.length; if (options.total.bytes > backupLimits.recordBytes) throw tooLarge(`These conversations are larger than ${mebibytes(backupLimits.recordBytes)}, the most a backup can hold.`);
    await writePrivate(join(directory, 'records', name), data);
    chunks.push({ name, kind, rows: lines.length, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') }); lines = []; bytes = 0; options.progress?.(count);
    await new Promise(resolve => setImmediate(resolve));
  };
  for (const row of rows) {
    if (++count > options.limit) throw tooLarge(`A backup holds at most ${options.limit.toLocaleString('en-US')} ${kind === 'sessions' ? 'conversations' : 'messages'}. Delete old conversations, or back up without conversation content.`);
    const size = Buffer.byteLength(row) + 1; if (size > backupLimits.lineBytes) throw tooLarge('One message is too large for a backup.');
    if (bytes && bytes + size > backupLimits.chunkBytes) await flush();
    lines.push(row); bytes += size;
    if (count % 500 === 0) { options.signal?.throwIfAborted(); await new Promise(resolve => setImmediate(resolve)); }
  }
  await flush(); return chunks;
}
/** The parsed rows of one kind, chunk by chunk, each chunk verified before any of its rows is returned. */
export async function* readChunks(directory: string, manifest: any, kind: Chunk['kind'], signal?: AbortSignal): AsyncGenerator<any[]> {
  for (const chunk of manifest.chunks as Chunk[]) {
    if (chunk.kind !== kind) continue; signal?.throwIfAborted();
    const path = join(directory, 'records', chunk.name); privateFile(path); if (lstatSync(path).size !== chunk.bytes) throw new Error('Backup contents changed');
    const data = await readFile(path); if (createHash('sha256').update(data).digest('hex') !== chunk.sha256) throw new Error('Backup contents changed');
    const out: any[] = [], decoder = new StringDecoder('utf8');
    for (let from = 0; from < data.length;) { const at = data.indexOf(10, from), end = at < 0 ? data.length : at; out.push(JSON.parse(decoder.write(data.subarray(from, end)) + decoder.end())); from = end + 1; }
    if (out.length !== chunk.rows) throw new Error('Backup contents changed');
    yield out; await new Promise(resolve => setImmediate(resolve));
  }
}
const count = (value: unknown, limit: number) => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= limit;
/** Reads and checks a backup the way a restore will. Works for both formats; the older one keeps its rows inside profile.json. */
export async function openBackup(directory: string, signal?: AbortSignal): Promise<{ manifest: any; data: any; sessions: number; messages: number }> {
  const manifestPath = join(directory, 'manifest.json'); privateFile(manifestPath); if (lstatSync(manifestPath).size > backupLimits.manifestBytes) throw new Error('Unsupported backup format');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (![1, 2].includes(manifest?.version) || typeof manifest.includeContent !== 'boolean') throw new Error('Unsupported backup format');
  const profile = join(directory, 'profile.json'); privateFile(profile); if (lstatSync(profile).size > backupLimits.profileBytes) throw new Error('Backup exceeds the review limit');
  const bytes = await readFile(profile); if (createHash('sha256').update(bytes).digest('hex') !== manifest.profileDigest) throw new Error('Backup contents changed');
  const data = JSON.parse(bytes.toString()); if (data?.version !== manifest.version || !Array.isArray(data.folders) || !Array.isArray(data.attachments)) throw new Error('Invalid profile backup');
  if (manifest.version === 1) {
    if (!Array.isArray(data.sessions) || !Array.isArray(data.messages) || data.sessions.length > backupLimits.sessions || data.messages.length > backupLimits.messages) throw new Error('Invalid profile backup');
    return { manifest, data, sessions: data.sessions.length, messages: data.messages.length };
  }
  const chunks = manifest.chunks as Chunk[];
  if (!Array.isArray(chunks) || chunks.length > 20_000 || chunks.some(chunk => !/^(?:sessions|messages)-\d{5}\.jsonl$/.test(chunk?.name) || !chunk.name.startsWith(chunk.kind + '-') || !/^[0-9a-f]{64}$/.test(chunk.sha256) || !count(chunk.rows, backupLimits.messages) || !count(chunk.bytes, backupLimits.lineBytes + backupLimits.chunkBytes)) || new Set(chunks.map(chunk => chunk.name)).size !== chunks.length) throw new Error('Invalid profile backup');
  const total = (kind: Chunk['kind']) => chunks.filter(chunk => chunk.kind === kind).reduce((sum, chunk) => sum + chunk.rows, 0), sessions = total('sessions'), messages = total('messages');
  if (sessions > backupLimits.sessions || messages > backupLimits.messages || sessions !== manifest.sessions || messages !== manifest.messages || chunks.reduce((sum, chunk) => sum + chunk.bytes, 0) > backupLimits.recordBytes) throw new Error('Invalid profile backup');
  for (const chunk of chunks) { const path = join(directory, 'records', chunk.name); privateFile(path); if (lstatSync(path).size !== chunk.bytes || await fileDigest(path, signal) !== chunk.sha256) throw new Error('Backup contents changed'); }
  return { manifest, data, sessions, messages };
}
/** The rows of a backup in groups, whichever format it has. */
export async function* backupRows(directory: string, opened: { manifest: any; data: any }, kind: Chunk['kind'], signal?: AbortSignal): AsyncGenerator<any[]> {
  if (opened.manifest.version === 1) { const rows = opened.data[kind]; for (let at = 0; at < rows.length; at += 2000) { signal?.throwIfAborted(); yield rows.slice(at, at + 2000); await new Promise(resolve => setImmediate(resolve)); } }
  else yield* readChunks(directory, opened.manifest, kind, signal);
}
