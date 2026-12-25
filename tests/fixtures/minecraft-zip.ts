/**
 * Pure-Node ZIP/JAR fixture builder for Minecraft workspace tests (valid & adversarial archives).
 */
import { writeFileSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export type ZipFixtureEntry = {
  name: string;
  content: string | Buffer;
  compress?: boolean;
  /** Optional POSIX external file attributes (e.g. `0o120777 << 16` for symlink). */
  externalAttr?: number;
  /** Optional versionMadeBy (e.g. `(3 << 8) | 20` for Unix). */
  versionMadeBy?: number;
  /** Override declared uncompressed size in header (for zip-bomb spoof tests). */
  spoofUncompressedSize?: number;
  /** Declared compressed size, without that many bytes being there. */
  spoofCompressedSize?: number;
  /** A checksum, flag bits, method or local-header name that disagree with the content. */
  crc?: number; flags?: number; method?: number; localName?: string;
  /** Writes the sizes and the offset in a ZIP64 extra field, as writers of large archives do. */
  zip64?: boolean;
};

export function buildZipBuffer(entries: ZipFixtureEntry[], options: { spoofEntryCount?: number } = {}): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8');
    const method = entry.method ?? (entry.compress ? 8 : 0), flags = entry.flags ?? 0x0800, localName = Buffer.from(entry.localName ?? entry.name, 'utf8');
    const payload = entry.compress ? deflateRawSync(raw) : raw;
    const crc = entry.crc ?? crc32(raw), declaredCompressed = entry.spoofCompressedSize ?? payload.length;
    const declaredUncompressed = entry.spoofUncompressedSize ?? raw.length;

    const lfh = Buffer.alloc(30 + localName.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(declaredCompressed, 18);
    lfh.writeUInt32LE(declaredUncompressed, 22);
    lfh.writeUInt16LE(localName.length, 26);
    lfh.writeUInt16LE(0, 28);
    localName.copy(lfh, 30);

    localParts.push(lfh, payload);

    const extra = Buffer.alloc(entry.zip64 ? 28 : 0);
    if (entry.zip64) { extra.writeUInt16LE(1, 0); extra.writeUInt16LE(24, 2); extra.writeBigUInt64LE(BigInt(declaredUncompressed), 4); extra.writeBigUInt64LE(BigInt(declaredCompressed), 12); extra.writeBigUInt64LE(BigInt(offset), 20); }
    const cdh = Buffer.alloc(46 + nameBuf.length + extra.length);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(entry.versionMadeBy ?? ((3 << 8) | 20), 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(entry.zip64 ? 0xffffffff : declaredCompressed, 20);
    cdh.writeUInt32LE(entry.zip64 ? 0xffffffff : declaredUncompressed, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(extra.length, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt32LE((entry.externalAttr ?? 0) >>> 0, 38);
    cdh.writeUInt32LE(entry.zip64 ? 0xffffffff : offset, 42);
    nameBuf.copy(cdh, 46); extra.copy(cdh, 46 + nameBuf.length);
    cdParts.push(cdh);

    offset += lfh.length + payload.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  const count = options.spoofEntryCount ?? entries.length;
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(Math.min(count, 0xffff), 8);
  eocd.writeUInt16LE(Math.min(count, 0xffff), 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  if (options.spoofEntryCount && options.spoofEntryCount > 0xffff) {
    // Emit ZIP64 EOCD + Locator declaring > 65536 entries
    const z64EocdOffset = offset + cdBuf.length;
    const z64Eocd = Buffer.alloc(56);
    z64Eocd.writeUInt32LE(0x06064b50, 0);
    z64Eocd.writeBigUInt64LE(44n, 4);
    z64Eocd.writeUInt16LE(45, 12);
    z64Eocd.writeUInt16LE(45, 14);
    z64Eocd.writeBigUInt64LE(BigInt(options.spoofEntryCount), 24);
    z64Eocd.writeBigUInt64LE(BigInt(options.spoofEntryCount), 32);
    z64Eocd.writeBigUInt64LE(BigInt(cdBuf.length), 40);
    z64Eocd.writeBigUInt64LE(BigInt(offset), 48);

    const z64Loc = Buffer.alloc(20);
    z64Loc.writeUInt32LE(0x07064b50, 0);
    z64Loc.writeUInt32LE(0, 4);
    z64Loc.writeBigUInt64LE(BigInt(z64EocdOffset), 8);
    z64Loc.writeUInt32LE(1, 16);

    return Buffer.concat([...localParts, cdBuf, z64Eocd, z64Loc, eocd]);
  }

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

export function writeZipFile(filePath: string, entries: ZipFixtureEntry[], options?: { spoofEntryCount?: number }) {
  writeFileSync(filePath, buildZipBuffer(entries, options));
}
