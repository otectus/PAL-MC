/** Code that can add packs or change resources while the game runs. Found by name only; nothing is executed. */
import type { JarIndex } from './index.ts';
import { ConfinedRoot, CoverageLog, ReadRefusal } from './reader.ts';
import { withoutComments } from './modules.ts';
import { redactText } from './redact.ts';
import type { ProgrammaticHook } from './types.ts';
import { ZipArchive, ZipSecurityError } from './zip-reader.ts';

const patterns: { kind: ProgrammaticHook['kind']; regex: RegExp }[] = [
  { kind: 'AddPackFindersEvent', regex: /AddPackFindersEvent|registerBuiltinResourcePack/ },
  { kind: 'SimpleJsonResourceReloadListener', regex: /SimpleJsonResourceReloadListener|ResourceManagerReloadListener|PreparableReloadListener/ },
  { kind: 'PackPosition', regex: /Pack(?:\$|\.)Position/ },
  { kind: 'DynamicNormalizer', regex: /StarterPolicy|ReloadableServerResources|normalizeResources|ResourceNormalizer/ },
];
export type HookScan = { hooks: ProgrammaticHook[]; more: number };
const keep = 24;

export async function sourceHooks(root: ConfinedRoot, folders: string[], coverage: CoverageLog, signal?: AbortSignal): Promise<HookScan> {
  const out: HookScan = { hooks: [], more: 0 }, queue = [...folders]; let files = 0;
  while (queue.length) {
    const folder = queue.shift()!;
    let listed; try { listed = await root.list(folder, signal); } catch (error: any) { if (error instanceof ReadRefusal && error.code === 'missing') continue; coverage.failed(folder, error); continue; }
    for (const entry of listed.entries) {
      if (entry.kind === 'folder') { if (!entry.name.startsWith('.')) queue.push(entry.path); continue; }
      if (!/\.(?:java|kt)$/i.test(entry.name)) continue;
      coverage.seen(); if (++files > 20_000) { coverage.omit(1, 'source-file-limit'); return out; }
      let text; try { text = await root.text(entry.path, 1024 * 1024, signal); coverage.read(); } catch (error) { coverage.failed(entry.path, error); continue; }
      if (!patterns.some(item => item.regex.test(text))) continue;
      const lines = withoutComments(text).split('\n');
      for (const [index, line] of lines.entries()) for (const { kind, regex } of patterns) if (regex.test(line) && !/^\s*import\b/.test(line)) { if (out.hooks.length < keep) out.hooks.push({ kind, file: entry.path, line: index + 1, snippet: redactText(line.trim(), 180) }); else out.more++; }
    }
  }
  return out;
}
/** The same names in compiled classes. Computed once per JAR content and remembered. */
export async function jarHooks(index: JarIndex, root: ConfinedRoot, rel: string, sha256: string, coverage: CoverageLog, signal?: AbortSignal): Promise<HookScan> {
  const name = rel.split('/').at(-1)!;
  try {
    const found = await index.fact(sha256, 'hooks', 1, async () => {
      const out: HookScan & { skipped: number } = { hooks: [], more: 0, skipped: 0 };
      await root.stable(rel, async (handle, identity) => {
        const archive = await ZipArchive.open(handle, identity.size, signal); let bytes = 0;
        out.hooks = []; out.more = 0; out.skipped = 0;
        for (const entry of archive.entries) {
          if (entry.isDirectory || !/\.(?:class|java|kt)$/.test(entry.name)) continue;
          if (entry.uncompressedSize > 1024 * 1024 || (bytes += entry.uncompressedSize) > 96 * 1024 * 1024) { out.skipped++; continue; }
          let text; try { text = (await archive.read(entry.name, 1024 * 1024)).toString('latin1'); } catch (error) { signal?.throwIfAborted(); if (!(error instanceof ZipSecurityError)) throw error; out.skipped++; continue; }
          for (const { kind, regex } of patterns) if (regex.test(text)) {
            const packs = kind === 'AddPackFindersEvent' ? [...new Set([...text.matchAll(/(?:builtin_packs|resourcepacks|datapacks|packs)\/[A-Za-z0-9_./-]+/g)].map(item => item[0]))].slice(0, 4) : [];
            const snippet = kind === 'PackPosition' ? `Pack.Position${/\bTOP\b/.test(text) ? '.TOP' : ''} reference` : `${regex.exec(text)![0]} reference${packs.length ? ` naming ${packs.join(', ')}` : ''}`;
            if (out.hooks.length < keep) out.hooks.push({ kind, file: `${name}!/${entry.name}`, line: 1, snippet }); else out.more++;
          }
        }
      }, signal);
      return out;
    });
    coverage.omit(found.skipped, 'class-not-read'); return found;
  } catch (error) { signal?.throwIfAborted(); coverage.failed(rel, error); return { hooks: [], more: 0 }; }
}
