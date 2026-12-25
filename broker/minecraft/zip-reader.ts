/**
 * Bounded ZIP/JAR reader over one open file, and the streaming SHA-256 used beside it.
 *
 *  - Pure Node stdlib, no dependencies, no extraction to disk.
 *  - Every size is checked before memory for it is allocated: declared sizes, the compressed input, the
 *    central directory and the number of entries.
 *  - A member is returned only when its bytes agree with the declared size and CRC-32, its local header names
 *    the same member, and the archive does not hold two different members under that name.
 *  - Refuses zip-slip names (`..`, leading `/`, backslashes, NUL), symbolic-link entries, encrypted members and
 *    unknown compression methods, each with its own reason.
 */
import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { crc32, inflateRaw } from 'node:zlib';
import { fileIdentity, hashHandle } from './reader.ts';

export const ZIP_LIMITS = {
  maxEntries: 65_536,
  maxMemberBytes: 2 * 1024 * 1024,
  maxInflateRatio: 100,
  maxCentralDirBytes: 32 * 1024 * 1024,
  eocdSearchWindow: 65_535 + 22,
} as const;

export class ZipSecurityError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ZipSecurityError';
    this.code = code;
  }
}

export type ZipEntryInfo = {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  crc32: number;
  localHeaderOffset: number;
  isDirectory: boolean;
  /** Why this member cannot be read although the archive can, such as `encrypted`. */
  problem?: string;
};
export type ZipListing = { entries: ZipEntryInfo[]; truncated?: boolean };

const shown = (name: string) => name.slice(0, 120).replace(/[\x00-\x1f\x7f]/g, '?');
function checkEntryName(raw: string) {
  if (!raw || raw.includes('\0') || raw.includes('\\') || raw.startsWith('/')) throw new ZipSecurityError('unsafe_entry_path', `Refused unsafe archive entry path: ${shown(raw)}`);
  if (raw.split('/').includes('..')) throw new ZipSecurityError('zip_slip', `Refused zip-slip archive entry: ${shown(raw)}`);
}
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
/** Names are UTF-8. Bytes that are not get a readable stand-in, and that member cannot be read. */
function entryName(bytes: Buffer): { name: string; problem?: string } {
  try { return { name: strictUtf8.decode(bytes) }; } catch { return { name: bytes.toString('latin1'), problem: 'unsupported_encoding' }; }
}
function isUnixSymlink(versionMadeBy: number, externalAttr: number): boolean {
  const host = versionMadeBy >>> 8;
  return ((externalAttr >>> 16) & 0o170000) === 0o120000 && (host === 3 || host === 19 || host === 0);
}
function safeNumber(value: bigint, what: string): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new ZipSecurityError('invalid_zip64', `ZIP64 ${what} is out of range`);
  return Number(value);
}
async function exact(handle: FileHandle, position: number, length: number, signal?: AbortSignal): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  for (let done = 0; done < length;) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(buffer, done, length - done, position + done);
    if (bytesRead <= 0) throw new ZipSecurityError('truncated_zip', 'The archive ended before its expected size');
    done += bytesRead;
  }
  return buffer;
}

async function centralDirectory(handle: FileHandle, fileSize: number, signal?: AbortSignal): Promise<ZipEntryInfo[]> {
  signal?.throwIfAborted();
  if (fileSize < 22) throw new ZipSecurityError('invalid_zip', 'Archive is smaller than minimum ZIP header');
  const tailSize = Math.min(fileSize, ZIP_LIMITS.eocdSearchWindow), tail = await exact(handle, fileSize - tailSize, tailSize, signal);
  let end = -1;
  for (let i = tailSize - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tailSize) { end = i; break; }
  if (end < 0) throw new ZipSecurityError('invalid_zip', 'Missing ZIP end-of-central-directory signature');
  if (tail.readUInt16LE(end + 4) !== tail.readUInt16LE(end + 6)) throw new ZipSecurityError('unsupported_multidisk', 'Archives split over several files are not supported');

  let count = tail.readUInt16LE(end + 10), size = tail.readUInt32LE(end + 12), offset = tail.readUInt32LE(end + 16), zip64 = false;
  const endPosition = fileSize - tailSize + end;
  if (endPosition >= 20) {
    const locator = end >= 20 ? tail.subarray(end - 20, end) : await exact(handle, endPosition - 20, 20, signal);
    if (locator.readUInt32LE(0) === 0x07064b50) {
      const position = safeNumber(locator.readBigUInt64LE(8), 'directory offset');
      if (position + 56 > fileSize) throw new ZipSecurityError('invalid_zip64', 'ZIP64 directory record is out of bounds');
      const record = await exact(handle, position, 56, signal);
      if (record.readUInt32LE(0) !== 0x06064b50) throw new ZipSecurityError('invalid_zip64', 'ZIP64 directory record is malformed');
      const declared = record.readBigUInt64LE(32);
      if (declared > BigInt(ZIP_LIMITS.maxEntries)) throw new ZipSecurityError('too_many_entries', `Archive declares ${declared} entries (limit ${ZIP_LIMITS.maxEntries})`);
      count = Number(declared); size = safeNumber(record.readBigUInt64LE(40), 'directory size'); offset = safeNumber(record.readBigUInt64LE(48), 'directory offset'); zip64 = true;
    }
  }
  if (count > ZIP_LIMITS.maxEntries) throw new ZipSecurityError('too_many_entries', `Archive declares ${count} entries (limit ${ZIP_LIMITS.maxEntries})`);
  if (size > ZIP_LIMITS.maxCentralDirBytes) throw new ZipSecurityError('central_dir_too_large', `ZIP central directory exceeds ${ZIP_LIMITS.maxCentralDirBytes} bytes`);
  if (offset + size > endPosition) throw new ZipSecurityError('invalid_central_dir', 'ZIP central directory bounds exceed file size');

  const cd = await exact(handle, offset, size, signal), entries: ZipEntryInfo[] = [];
  let pos = 0;
  while (pos < size) {
    if ((entries.length & 1023) === 0) signal?.throwIfAborted();
    if (pos + 46 > size || cd.readUInt32LE(pos) !== 0x02014b50) throw new ZipSecurityError('invalid_central_dir', 'Malformed ZIP central directory entry signature');
    if (entries.length >= ZIP_LIMITS.maxEntries) throw new ZipSecurityError('too_many_entries', `Archive exceeds ${ZIP_LIMITS.maxEntries} entries`);
    const flags = cd.readUInt16LE(pos + 8), compressionMethod = cd.readUInt16LE(pos + 10), nameLength = cd.readUInt16LE(pos + 28), extraLength = cd.readUInt16LE(pos + 30);
    let compressedSize = cd.readUInt32LE(pos + 20), uncompressedSize = cd.readUInt32LE(pos + 24), localHeaderOffset = cd.readUInt32LE(pos + 42);
    const recordEnd = pos + 46 + nameLength + extraLength + cd.readUInt16LE(pos + 32);
    if (recordEnd > size) throw new ZipSecurityError('truncated_zip', 'Central directory entry overflows central directory');
    const decoded = entryName(cd.subarray(pos + 46, pos + 46 + nameLength)), name = decoded.name;
    if (isUnixSymlink(cd.readUInt16LE(pos + 4), cd.readUInt32LE(pos + 38))) throw new ZipSecurityError('symlink_entry', `Refused symlink entry in archive: ${shown(name)}`);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      let at = pos + 46 + nameLength, found = false;
      const extraEnd = at + extraLength;
      while (at + 4 <= extraEnd) {
        const id = cd.readUInt16LE(at), length = cd.readUInt16LE(at + 2); at += 4;
        if (at + length > extraEnd) break;
        if (id === 0x0001) {
          let cursor = at;
          const next = (what: string) => {
            if (cursor + 8 > at + length) throw new ZipSecurityError('invalid_zip64', `ZIP64 ${what} of ${shown(name)} is missing`);
            const value = safeNumber(cd.readBigUInt64LE(cursor), what); cursor += 8; return value;
          };
          if (uncompressedSize === 0xffffffff) uncompressedSize = next('size');
          if (compressedSize === 0xffffffff) compressedSize = next('compressed size');
          if (localHeaderOffset === 0xffffffff) localHeaderOffset = next('header offset');
          found = true; break;
        }
        at += length;
      }
      if (!found) throw new ZipSecurityError('invalid_zip64', `ZIP64 sizes of ${shown(name)} are missing`);
    }
    checkEntryName(name);
    const problem = decoded.problem || (flags & 0x2041 ? 'encrypted' : undefined);
    entries.push({ name, compressionMethod, compressedSize, uncompressedSize, crc32: cd.readUInt32LE(pos + 16), localHeaderOffset, isDirectory: name.endsWith('/'), ...(problem ? { problem } : {}) });
    pos = recordEnd;
  }
  // Writers without ZIP64 store the count modulo 65,536.
  if (zip64 ? entries.length !== count : (entries.length & 0xffff) !== count) throw new ZipSecurityError('entry_count_mismatch', `Archive declares ${count} entries but lists ${entries.length}`);
  return entries;
}

/** One archive opened once: its directory is parsed a single time however many members are read. */
export class ZipArchive {
  readonly entries: ZipEntryInfo[];
  private readonly handle: FileHandle;
  private readonly size: number;
  private readonly signal?: AbortSignal;
  private names?: Map<string, ZipEntryInfo | 'ambiguous'>;
  private constructor(handle: FileHandle, size: number, entries: ZipEntryInfo[], signal?: AbortSignal) { this.handle = handle; this.size = size; this.entries = entries; this.signal = signal; }
  static async open(handle: FileHandle, size: number, signal?: AbortSignal) { return new ZipArchive(handle, size, await centralDirectory(handle, size, signal), signal); }

  private index() {
    if (this.names) return this.names;
    this.names = new Map();
    for (const entry of this.entries) {
      const seen = this.names.get(entry.name);
      // Two copies of the same bytes read the same either way. Different ones have no single answer.
      this.names.set(entry.name, seen === undefined ? entry : seen !== 'ambiguous' && seen.crc32 === entry.crc32 && seen.uncompressedSize === entry.uncompressedSize ? seen : 'ambiguous');
    }
    return this.names;
  }
  has(name: string) { return this.index().has(name); }
  /** Names held by more than one member with different contents. */
  ambiguous(): string[] { return [...this.index()].filter(([, entry]) => entry === 'ambiguous').map(([name]) => name); }
  async read(name: string, maxBytes: number = ZIP_LIMITS.maxMemberBytes): Promise<Buffer> {
    const entry = this.index().get(name);
    if (!entry) throw new ZipSecurityError('entry_not_found', `Entry not found in archive: ${shown(name)}`);
    if (entry === 'ambiguous') throw new ZipSecurityError('duplicate_entry', `Archive holds different members named ${shown(name)}`);
    return await this.member(entry, Math.min(maxBytes, ZIP_LIMITS.maxMemberBytes));
  }
  private async member(entry: ZipEntryInfo, maxBytes: number): Promise<Buffer> {
    const { signal } = this, label = shown(entry.name);
    signal?.throwIfAborted();
    if (entry.isDirectory) return Buffer.alloc(0);
    if (entry.problem) throw new ZipSecurityError(entry.problem, entry.problem === 'encrypted' ? `Archive entry ${label} is encrypted` : `Archive entry ${label} has a name in an unsupported encoding`);
    if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) throw new ZipSecurityError('unsupported_method', `Unsupported ZIP compression method ${entry.compressionMethod} for ${label}`);
    if (entry.uncompressedSize > maxBytes) throw new ZipSecurityError('member_too_large', `Archive entry ${label} is ${entry.uncompressedSize} bytes (limit ${maxBytes})`);
    // The compressed input is held in memory too. Deflate can grow incompressible data by a few percent at most.
    if (entry.compressionMethod === 0 ? entry.compressedSize !== entry.uncompressedSize : entry.compressedSize > maxBytes + (maxBytes >>> 3) + 1024)
      throw new ZipSecurityError(entry.compressedSize > maxBytes ? 'member_too_large' : 'size_mismatch', `Archive entry ${label} declares ${entry.compressedSize} stored bytes for ${entry.uncompressedSize}`);
    if (entry.uncompressedSize > 64 * 1024 && entry.uncompressedSize / Math.max(1, entry.compressedSize) > ZIP_LIMITS.maxInflateRatio) throw new ZipSecurityError('inflate_ratio_exceeded', `Archive entry ${label} exceeds ${ZIP_LIMITS.maxInflateRatio}:1 compression ratio`);
    if (entry.localHeaderOffset + 30 > this.size) throw new ZipSecurityError('invalid_local_header', `Local header offset out of bounds for ${label}`);
    const header = await exact(this.handle, entry.localHeaderOffset, 30, signal);
    if (header.readUInt32LE(0) !== 0x04034b50) throw new ZipSecurityError('invalid_local_header', `Malformed local file header for ${label}`);
    const nameLength = header.readUInt16LE(26), data = entry.localHeaderOffset + 30 + nameLength + header.readUInt16LE(28);
    if (data + entry.compressedSize > this.size) throw new ZipSecurityError('truncated_member', `Compressed payload out of bounds for ${label}`);
    const localName = await exact(this.handle, entry.localHeaderOffset + 30, nameLength, signal);
    if (localName.toString('utf8') !== entry.name || header.readUInt16LE(8) !== entry.compressionMethod) throw new ZipSecurityError('header_mismatch', `The two headers of archive entry ${label} disagree`);
    const payload = await exact(this.handle, data, entry.compressedSize, signal);
    let value = payload;
    if (entry.compressionMethod === 8) {
      const limit = Math.min(maxBytes, Math.max(64 * 1024, entry.compressedSize * ZIP_LIMITS.maxInflateRatio));
      value = await new Promise<Buffer>((resolve, reject) => inflateRaw(payload, { maxOutputLength: Math.max(1, limit) }, (error: any, result) => !error ? resolve(result)
        : reject(error.code === 'ERR_BUFFER_TOO_LARGE' ? new ZipSecurityError(limit < maxBytes ? 'inflate_ratio_exceeded' : 'member_too_large', `Archive entry ${label} exceeded bounded inflate limit (${limit} bytes)`)
          : new ZipSecurityError('corrupt_deflate', `Corrupt deflate stream in ${label}: ${error.message}`))));
      signal?.throwIfAborted();
    }
    if (value.length !== entry.uncompressedSize) throw new ZipSecurityError('size_mismatch', `Archive entry ${label} holds ${value.length} bytes but declares ${entry.uncompressedSize}`);
    if (crc32(value) !== entry.crc32) throw new ZipSecurityError('crc_mismatch', `Archive entry ${label} does not match its checksum`);
    return value;
  }
}

async function withArchive<T>(filePath: string, signal: AbortSignal | undefined, use: (archive: ZipArchive) => Promise<T>): Promise<T> {
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new ZipSecurityError('invalid_zip', 'Not an ordinary file');
    return await use(await ZipArchive.open(handle, info.size, signal));
  } finally { await handle.close(); }
}
export async function listZipEntries(filePath: string, signal?: AbortSignal): Promise<ZipListing> {
  return await withArchive(filePath, signal, async archive => ({ entries: archive.entries }));
}
export async function readZipEntry(filePath: string, name: string, options: { maxBytes?: number; signal?: AbortSignal } = {}): Promise<Buffer> {
  return await withArchive(filePath, options.signal, archive => archive.read(name, options.maxBytes));
}
export async function sha256File(filePath: string, signal?: AbortSignal): Promise<{ sha256: string; size: number; dev: string; ino: string; mtimeMs: number }> {
  signal?.throwIfAborted();
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const identity = fileIdentity(await handle.stat({ bigint: true }));
    return { sha256: await hashHandle(handle, identity.size, signal), size: identity.size, dev: identity.dev, ino: identity.ino, mtimeMs: identity.mtimeMs };
  } finally { await handle.close(); }
}
