/** Small, disposable Minecraft projects and packs for tests. Nothing here is a real mod, instance or world. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { Core } from '../../broker/core.ts';
import { Store } from '../../broker/store.ts';
import type { Session } from '../../broker/types.ts';
import { writeZipFile, type ZipFixtureEntry } from './minecraft-zip.ts';

export function put(root: string, files: Record<string, string | Buffer | object>) {
  for (const [name, content] of Object.entries(files)) { const file = join(root, name); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content)); }
}
export function jar(file: string, entries: Record<string, string | Buffer | object>, extra: ZipFixtureEntry[] = []) {
  mkdirSync(dirname(file), { recursive: true });
  writeZipFile(file, [...Object.entries(entries).map(([name, content]) => ({ name, content: typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content) })), ...extra]);
}
export const modsToml = (modId: string, version = '1.0.0', more = '') => `modLoader="javafml"\nloaderVersion="[1,)"\nlicense="MIT"\n[[mods]]\nmodId="${modId}"\nversion="${version}"\ndisplayName="${modId}"\n${more}`;
export const forgeJar = (file: string, modId: string, version = '1.0.0', entries: Record<string, string | object> = {}) => jar(file, { 'META-INF/mods.toml': modsToml(modId, version), ...entries });
export const neoJar = (file: string, modId: string, version = '1.0.0', entries: Record<string, string | object> = {}) => jar(file, { 'META-INF/neoforge.mods.toml': modsToml(modId, version), ...entries });
export const instance = (name: string, gameVersion: string, loader: string) => ({ name, gameVersion, baseModLoader: { name: loader } });
export const forgeProject = (root: string, modId = 'example', files: Record<string, string | object> = {}) => put(root, {
  'settings.gradle': `rootProject.name='${modId}'\n`, 'build.gradle': `plugins { id 'net.minecraftforge.gradle' version '6.0.24' }\n`,
  'gradle.properties': `minecraft_version=1.20.1\nforge_version=47.3.0\nmod_id=${modId}\nmod_version=1.0.0\n`, 'src/main/resources/META-INF/mods.toml': modsToml(modId), ...files,
});
export const neoProject = (root: string, modId = 'example', files: Record<string, string | object> = {}) => put(root, {
  'settings.gradle': `rootProject.name='${modId}'\n`, 'build.gradle': `plugins { id 'net.neoforged.moddev' version '2.0.78' }\n`,
  'gradle.properties': `minecraft_version=1.21.1\nneo_version=21.1.148\nmod_id=${modId}\nmod_version=1.0.0\n`, 'src/main/resources/META-INF/neoforge.mods.toml': modsToml(modId), ...files,
});

/** A core on a temporary state folder, with the folder next to it for projects. */
export function minecraftFixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'pal mc fixture-')), sent: { provider: string; text: string; options: any }[] = [];
  const core = new Core(new Store(join(directory, 'state')), (session: Session) => ({ async send(text: string, _images: string[], options: any) { sent.push({ provider: session.provider, text, options }); }, async interrupt() {}, async close() {} }) as any);
  t.after(async () => { await core.close(); rmSync(directory, { recursive: true, force: true }); });
  let count = 0;
  const session = (cwd: string, provider = 'codex', more: Partial<Session> = {}): Session => {
    const value = { id: `00000000-0000-4000-8000-${String(++count).padStart(12, '0')}`, provider, mode: 'managed', title: 'Minecraft', cwd, model: provider === 'ollama' ? 'qwen3:8b' : 'model', effort: '', status: 'idle', created: Date.now(), updated: Date.now(), draft: '', draftRevision: '0', ...(provider === 'ollama' ? { ollama: { host: 'http://127.0.0.1:11434', tools: true } } : {}), ...more } as unknown as Session;
    core.store.saveSession(value); return value;
  };
  return { core, directory, at: (...parts: string[]) => join(directory, ...parts), session, sent };
}
