/**
 * Durable private files: the new content is written to an exclusive temporary file in the same directory,
 * flushed, renamed into place, and the directory entry is flushed too. A reader sees the old bytes or the new
 * ones, never a mixture, and a record written this way survives a crash that follows it.
 */
import { randomBytes } from 'node:crypto';
import { open, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export async function syncDirectory(path: string) {
  const directory = await open(path, 'r');
  // Some filesystems refuse to flush a directory; the rename itself is still atomic there.
  try { await directory.sync().catch((error: any) => { if (!['EINVAL', 'ENOTSUP', 'EISDIR'].includes(error?.code)) throw error; }); } finally { await directory.close(); }
}
export async function writeDurable(path: string, data: string | Buffer, options: { mode?: number; beforeReplace?: () => void | Promise<void> } = {}) {
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    const file = await open(temporary, 'wx', options.mode ?? 0o600);
    try { await file.writeFile(data); await file.sync(); } finally { await file.close(); }
    await options.beforeReplace?.();
    await rename(temporary, path);
  } catch (error) { await rm(temporary, { force: true }).catch(() => {}); throw error; }
  await syncDirectory(dirname(path));
}
