/**
 * Hardened pure-Node ZIP/JAR central-directory reader and streaming SHA-256 helper.
 *
 * Security & resource bounds (PAL_Minecraft_Plan.md §3.3 & PAL_Minecraft_Verification.md T-12):
 *  - Pure Node stdlib (`node:fs`, `node:zlib`, `node:crypto`), zero external dependencies.
 *  - Max entries per archive: 65,536.
 *  - Max single member read: 2 MiB (configurable lower cap).
 *  - Max decompression ratio: 100:1 (enforced both on declared header and streaming inflate output).
 *  - Rejects zip-slip (`..`, leading `/`, backslashes, NUL bytes) and symlink entries.
 *  - Streaming SHA-256 over a single open file descriptor (never buffers entire multi-MB JARs).
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, stat, type FileHandle } from 'node:fs/promises';
import { createInflateRaw } from 'node:zlib';

export const ZIP_LIMITS = {
  maxEntries: 65_536,
  maxMemberBytes: 2 * 1024 * 1024,
  maxInflateRatio: 100,
  maxCentralDirBytes: 32 * 1024 * 1024,
  eocdSearchWindow: 65_536 + 22,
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
};

export type ZipListing = {
  entries: ZipEntryInfo[];
  truncated?: boolean;
};

function safeEntryName(raw: string): string {
  if (!raw || raw.includes('\0') || raw.includes('\\') || raw.startsWith('/')) {
    throw new ZipSecurityError('unsafe_entry_path', `Refused unsafe archive entry path: ${raw.slice(0, 120)}`);
  }
  const parts = raw.split('/');
  for (const part of parts) {
    if (part === '..') {
      throw new ZipSecurityError('zip_slip', `Refused zip-slip archive entry: ${raw.slice(0, 120)}`);
    }
  }
  return raw;
}

function isUnixSymlink(versionMadeBy: number, externalAttr: number): boolean {
  const hostOs = versionMadeBy >>> 8;
  // 3 = Unix, 19 = macOS; also defensively check mode bits whenever upper 16 bits carry a POSIX mode.
  const unixMode = (externalAttr >>> 16) & 0o170000;
  if (unixMode === 0o120000 && (hostOs === 3 || hostOs === 19 || hostOs === 0)) return true;
  return false;
}

async function parseCentralDirectoryFromHandle(handle: FileHandle, fileSize: number, signal?: AbortSignal): Promise<ZipEntryInfo[]> {
  signal?.throwIfAborted();
  if (fileSize < 22) throw new ZipSecurityError('invalid_zip', 'Archive is smaller than minimum ZIP header');
  const tailSize = Math.min(fileSize, ZIP_LIMITS.eocdSearchWindow);
  const tailOffset = fileSize - tailSize;
  const tail = Buffer.allocUnsafe(tailSize);
  const { bytesRead } = await handle.read(tail, 0, tailSize, tailOffset);
  if (bytesRead < 22) throw new ZipSecurityError('invalid_zip', 'Could not read ZIP end-of-central-directory');

  // Scan backward for EOCD signature 0x06054b50
  let eocdPos = -1;
  for (let i = bytesRead - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      const commentLen = tail.readUInt16LE(i + 20);
      if (i + 22 + commentLen === bytesRead) {
        eocdPos = i;
        break;
      }
    }
  }
  if (eocdPos < 0) throw new ZipSecurityError('invalid_zip', 'Missing ZIP end-of-central-directory signature');

  let entryCount = tail.readUInt16LE(eocdPos + 10);
  let cdSize = tail.readUInt32LE(eocdPos + 12);
  let cdOffset = tail.readUInt32LE(eocdPos + 16);

  // Check for ZIP64 End of Central Directory Locator right before EOCD
  if (eocdPos >= 20 && tail.readUInt32LE(eocdPos - 20) === 0x07064b50) {
    const zip64EocdOffset = Number(tail.readBigUInt64LE(eocdPos - 12));
    if (zip64EocdOffset >= 0 && zip64EocdOffset + 56 <= fileSize) {
      const z64 = Buffer.allocUnsafe(56);
      await handle.read(z64, 0, 56, zip64EocdOffset);
      if (z64.readUInt32LE(0) === 0x06064b50) {
        const count64 = z64.readBigUInt64LE(32);
        const size64 = z64.readBigUInt64LE(40);
        const off64 = z64.readBigUInt64LE(48);
        if (count64 > BigInt(ZIP_LIMITS.maxEntries)) {
          throw new ZipSecurityError('too_many_entries', `Archive declares ${count64} entries (limit ${ZIP_LIMITS.maxEntries})`);
        }
        entryCount = Number(count64);
        cdSize = Number(size64);
        cdOffset = Number(off64);
      }
    }
  }

  if (entryCount > ZIP_LIMITS.maxEntries) {
    throw new ZipSecurityError('too_many_entries', `Archive declares ${entryCount} entries (limit ${ZIP_LIMITS.maxEntries})`);
  }
  if (cdSize > ZIP_LIMITS.maxCentralDirBytes) {
    throw new ZipSecurityError('central_dir_too_large', `ZIP central directory exceeds ${ZIP_LIMITS.maxCentralDirBytes} bytes`);
  }
  if (cdOffset < 0 || cdOffset + cdSize > fileSize) {
    throw new ZipSecurityError('invalid_central_dir', 'ZIP central directory bounds exceed file size');
  }

  const cd = Buffer.allocUnsafe(cdSize);
  let cdRead = 0;
  while (cdRead < cdSize) {
    signal?.throwIfAborted();
    const res = await handle.read(cd, cdRead, cdSize - cdRead, cdOffset + cdRead);
    if (res.bytesRead <= 0) break;
    cdRead += res.bytesRead;
  }
  if (cdRead < cdSize) throw new ZipSecurityError('truncated_zip', 'Truncated ZIP central directory');

  const entries: ZipEntryInfo[] = [];
  let pos = 0;
  while (pos + 46 <= cdSize) {
    if ((entries.length & 1023) === 0) signal?.throwIfAborted();
    if (cd.readUInt32LE(pos) !== 0x02014b50) {
      throw new ZipSecurityError('invalid_central_dir', 'Malformed ZIP central directory entry signature');
    }
    if (entries.length >= ZIP_LIMITS.maxEntries) {
      throw new ZipSecurityError('too_many_entries', `Archive exceeds ${ZIP_LIMITS.maxEntries} entries`);
    }
    const versionMadeBy = cd.readUInt16LE(pos + 4);
    const generalBitFlag = cd.readUInt16LE(pos + 8);
    const compressionMethod = cd.readUInt16LE(pos + 10);
    const crc32 = cd.readUInt32LE(pos + 16);
    let compressedSize = cd.readUInt32LE(pos + 20);
    let uncompressedSize = cd.readUInt32LE(pos + 24);
    const nameLen = cd.readUInt16LE(pos + 28);
    const extraLen = cd.readUInt16LE(pos + 30);
    const commentLen = cd.readUInt16LE(pos + 32);
    const externalAttr = cd.readUInt32LE(pos + 38);
    let localHeaderOffset = cd.readUInt32LE(pos + 42);

    const recordEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > cdSize) throw new ZipSecurityError('truncated_zip', 'Central directory entry overflows central directory');

    const rawName = cd.subarray(pos + 46, pos + 46 + nameLen).toString((generalBitFlag & 0x0800) ? 'utf8' : 'utf8');
    if (isUnixSymlink(versionMadeBy, externalAttr)) {
      throw new ZipSecurityError('symlink_entry', `Refused symlink entry in archive: ${rawName.slice(0, 120)}`);
    }

    // Parse ZIP64 extra field if needed
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      let extraPos = pos + 46 + nameLen;
      const extraEnd = extraPos + extraLen;
      while (extraPos + 4 <= extraEnd) {
        const headerId = cd.readUInt16LE(extraPos);
        const dataSize = cd.readUInt16LE(extraPos + 2);
        extraPos += 4;
        if (headerId === 0x0001 && extraPos + dataSize <= extraEnd) {
          let cursor = extraPos;
          if (uncompressedSize === 0xffffffff && cursor + 8 <= extraPos + dataSize) {
            uncompressedSize = Number(cd.readBigUInt64LE(cursor));
            cursor += 8;
          }
          if (compressedSize === 0xffffffff && cursor + 8 <= extraPos + dataSize) {
            compressedSize = Number(cd.readBigUInt64LE(cursor));
            cursor += 8;
          }
          if (localHeaderOffset === 0xffffffff && cursor + 8 <= extraPos + dataSize) {
            localHeaderOffset = Number(cd.readBigUInt64LE(cursor));
          }
          break;
        }
        extraPos += dataSize;
      }
    }

    const name = safeEntryName(rawName);
    entries.push({
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      crc32,
      localHeaderOffset,
      isDirectory: name.endsWith('/'),
    });
    pos = recordEnd;
  }

  return entries;
}

async function readMemberFromHandle(
  handle: FileHandle,
  fileSize: number,
  entry: ZipEntryInfo,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  signal?.throwIfAborted();
  if (entry.isDirectory) return Buffer.alloc(0);
  if (entry.uncompressedSize > maxBytes) {
    throw new ZipSecurityError('member_too_large', `Archive entry ${entry.name} is ${entry.uncompressedSize} bytes (limit ${maxBytes})`);
  }
  if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
    throw new ZipSecurityError('unsupported_method', `Unsupported ZIP compression method ${entry.compressionMethod} for ${entry.name}`);
  }
  if (entry.compressedSize > 0 && entry.uncompressedSize / entry.compressedSize > ZIP_LIMITS.maxInflateRatio && entry.uncompressedSize > 64 * 1024) {
    throw new ZipSecurityError('inflate_ratio_exceeded', `Archive entry ${entry.name} exceeds ${ZIP_LIMITS.maxInflateRatio}:1 compression ratio`);
  }
  if (entry.localHeaderOffset < 0 || entry.localHeaderOffset + 30 > fileSize) {
    throw new ZipSecurityError('invalid_local_header', `Local header offset out of bounds for ${entry.name}`);
  }

  const lfh = Buffer.allocUnsafe(30);
  const lfhRead = await handle.read(lfh, 0, 30, entry.localHeaderOffset);
  if (lfhRead.bytesRead < 30 || lfh.readUInt32LE(0) !== 0x04034b50) {
    throw new ZipSecurityError('invalid_local_header', `Malformed local file header for ${entry.name}`);
  }
  const lfhNameLen = lfh.readUInt16LE(26);
  const lfhExtraLen = lfh.readUInt16LE(28);
  const dataOffset = entry.localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
  if (dataOffset + entry.compressedSize > fileSize) {
    throw new ZipSecurityError('truncated_member', `Compressed payload out of bounds for ${entry.name}`);
  }

  const compressed = Buffer.allocUnsafe(entry.compressedSize);
  let totalRead = 0;
  while (totalRead < entry.compressedSize) {
    signal?.throwIfAborted();
    const res = await handle.read(compressed, totalRead, entry.compressedSize - totalRead, dataOffset + totalRead);
    if (res.bytesRead <= 0) break;
    totalRead += res.bytesRead;
  }
  if (totalRead < entry.compressedSize) {
    throw new ZipSecurityError('truncated_member', `Truncated payload for ${entry.name}`);
  }

  if (entry.compressionMethod === 0) {
    if (compressed.length > maxBytes) {
      throw new ZipSecurityError('member_too_large', `Stored entry ${entry.name} exceeds ${maxBytes} bytes`);
    }
    return compressed;
  }

  // Streaming bounded inflate so forged uncompressedSize headers cannot cause a zip bomb OOM!
  const ratioCapBytes = Math.max(64 * 1024, Math.max(1, entry.compressedSize) * ZIP_LIMITS.maxInflateRatio);
  const effectiveMax = Math.min(maxBytes, ratioCapBytes);

  return await new Promise<Buffer>((resolve, reject) => {
    const inflate = createInflateRaw();
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      try { inflate.destroy(); } catch {}
      reject(err);
    };
    const onAbort = () => fail(new Error('Aborted'));
    if (signal) {
      if (signal.aborted) return fail(new Error('Aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
    }
    inflate.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > effectiveMax) {
        const code = total > maxBytes ? 'member_too_large' : 'inflate_ratio_exceeded';
        fail(new ZipSecurityError(code, `Archive entry ${entry.name} exceeded bounded inflate limit (${effectiveMax} bytes)`));
        return;
      }
      chunks.push(chunk);
    });
    inflate.on('error', (err) => fail(new ZipSecurityError('corrupt_deflate', `Corrupt deflate stream in ${entry.name}: ${err.message}`)));
    inflate.on('end', () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve(Buffer.concat(chunks, total));
    });
    inflate.end(compressed);
  });
}

export async function listZipEntries(filePath: string, signal?: AbortSignal): Promise<ZipListing> {
  const handle = await open(filePath, 'r');
  try {
    const info = await handle.stat();
    const entries = await parseCentralDirectoryFromHandle(handle, info.size, signal);
    return { entries };
  } finally {
    await handle.close();
  }
}

export async function readZipEntry(
  filePath: string,
  entryName: string,
  options: { maxBytes?: number; signal?: AbortSignal } = {},
): Promise<Buffer> {
  const maxBytes = Math.min(options.maxBytes ?? ZIP_LIMITS.maxMemberBytes, ZIP_LIMITS.maxMemberBytes);
  const handle = await open(filePath, 'r');
  try {
    const info = await handle.stat();
    const entries = await parseCentralDirectoryFromHandle(handle, info.size, options.signal);
    const match = entries.find(e => e.name === entryName);
    if (!match) throw new ZipSecurityError('entry_not_found', `Entry not found in archive: ${entryName}`);
    return await readMemberFromHandle(handle, info.size, match, maxBytes, options.signal);
  } finally {
    await handle.close();
  }
}

export async function readZipEntries(
  filePath: string,
  filter: (entry: ZipEntryInfo) => boolean,
  options: { maxBytes?: number; maxEntries?: number; signal?: AbortSignal } = {},
): Promise<{ entries: ZipEntryInfo[]; contents: Map<string, Buffer> }> {
  const maxBytes = Math.min(options.maxBytes ?? ZIP_LIMITS.maxMemberBytes, ZIP_LIMITS.maxMemberBytes);
  const maxEntries = options.maxEntries ?? 64;
  const handle = await open(filePath, 'r');
  try {
    const info = await handle.stat();
    const entries = await parseCentralDirectoryFromHandle(handle, info.size, options.signal);
    const contents = new Map<string, Buffer>();
    for (const entry of entries) {
      if (contents.size >= maxEntries) break;
      if (entry.isDirectory || !filter(entry)) continue;
      contents.set(entry.name, await readMemberFromHandle(handle, info.size, entry, maxBytes, options.signal));
    }
    return { entries, contents };
  } finally {
    await handle.close();
  }
}

export async function sha256File(
  filePath: string,
  signal?: AbortSignal,
): Promise<{ sha256: string; size: number; dev: number; ino: number; mtimeMs: number }> {
  signal?.throwIfAborted();
  const info = await stat(filePath);
  return await new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath, { highWaterMark: 128 * 1024 });
    const onAbort = () => {
      stream.destroy();
      reject(new Error('Aborted'));
    };
    if (signal) {
      if (signal.aborted) {
        stream.destroy();
        reject(new Error('Aborted'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', err => {
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    stream.on('end', () => {
      signal?.removeEventListener('abort', onAbort);
      resolve({
        sha256: hash.digest('hex'),
        size: info.size,
        dev: Number(info.dev),
        ino: Number(info.ino),
        mtimeMs: info.mtimeMs,
      });
    });
  });
}
