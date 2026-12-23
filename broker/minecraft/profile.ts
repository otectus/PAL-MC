/**
 * Optional local Minecraft modding profile loader/saver (`<state>/minecraft-profile.json`).
 *
 * Never ships private paths or frozen mod lists in defaults; gracefully returns `null` when
 * absent or warns without crashing when malformed.
 */
import { chmodSync, existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { privateDir } from '../paths.ts';
import { minecraftProfileSchema, type MinecraftProfile } from './types.ts';

export function profileFilePath(stateDir: string): string {
  return join(stateDir, 'minecraft-profile.json');
}

export async function loadMinecraftProfile(stateDir: string): Promise<{
  profile: MinecraftProfile | null;
  path: string;
  warning?: string;
}> {
  const filePath = profileFilePath(stateDir);
  if (!existsSync(filePath)) return { profile: null, path: filePath };
  try {
    const raw = await readFile(filePath, 'utf8');
    if (Buffer.byteLength(raw) > 256 * 1024) {
      return { profile: null, path: filePath, warning: 'minecraft-profile.json exceeds 256 KiB limit and was ignored.' };
    }
    const parsed = JSON.parse(raw);
    const validated = minecraftProfileSchema.safeParse(parsed);
    if (!validated.success) {
      const msg = validated.error.issues.slice(0, 3).map(i => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ');
      return { profile: null, path: filePath, warning: `Invalid minecraft-profile.json ignored: ${msg}` };
    }
    return { profile: validated.data, path: filePath };
  } catch (error: any) {
    return { profile: null, path: filePath, warning: `Could not read minecraft-profile.json: ${String(error?.message || error)}` };
  }
}

export async function saveMinecraftProfile(stateDir: string, input: unknown): Promise<{ profile: MinecraftProfile; path: string }> {
  const validated = minecraftProfileSchema.parse(input);
  privateDir(stateDir);
  const filePath = profileFilePath(stateDir);
  await writeFile(filePath, `${JSON.stringify(validated, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try { chmodSync(filePath, 0o600); } catch {}
  return { profile: validated, path: filePath };
}
