/**
 * Opt-in read-only import from an existing stock PAL installation (~/.local/state/pal).
 * Opens stock PAL's SQLite database strictly read-only (`readOnly: true`) and never
 * creates, writes, or deletes any file in stock PAL's state or config directories.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { stockPalStateDir } from './paths.ts';
import type { Store } from './store.ts';

export type StockPalPreview = {
  available: boolean;
  sourceDir: string | null;
  items: {
    personality: boolean;
    behaviorPresets: number;
    recipes: number;
    setups: number;
    ollamaHost: string | null;
  };
};

function readStockKv(dir: string): Map<string, unknown> {
  const dbPath = existsSync(join(dir, 'pal.sqlite')) ? join(dir, 'pal.sqlite') : join(dir, 'cere.sqlite');
  if (!existsSync(dbPath)) return new Map();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare('SELECT key, value FROM meta').all() as { key: string; value: string }[];
    const map = new Map<string, unknown>();
    for (const row of rows) {
      try { map.set(row.key, JSON.parse(row.value)); } catch {}
    }
    return map;
  } finally {
    db.close();
  }
}

export function previewStockPalImport(sourceOverride?: string): StockPalPreview {
  const dir = sourceOverride || stockPalStateDir();
  if (!dir) return { available: false, sourceDir: null, items: { personality: false, behaviorPresets: 0, recipes: 0, setups: 0, ollamaHost: null } };
  const kv = readStockKv(dir);
  const settings = (kv.get('settings') || {}) as Record<string, any>;
  const presets = Array.isArray((kv.get('behaviorPresets') as any)?.items) ? (kv.get('behaviorPresets') as any).items : [];
  const recipes = Array.isArray(kv.get('recipes')) ? (kv.get('recipes') as unknown[]) : [];
  const setups = Array.isArray(kv.get('workingSetups')) ? (kv.get('workingSetups') as unknown[]) : [];
  return {
    available: true,
    sourceDir: dir,
    items: {
      personality: typeof settings.personality === 'string' && settings.personality.trim().length > 0,
      behaviorPresets: presets.length,
      recipes: recipes.length,
      setups: setups.length,
      ollamaHost: typeof settings.ollama?.host === 'string' ? settings.ollama.host : null,
    },
  };
}

export function applyStockPalImport(
  store: Store,
  options: { personality?: boolean; presets?: boolean; recipes?: boolean; ollamaHost?: boolean; sourceOverride?: string },
): { imported: string[]; sourceDir: string } {
  const dir = options.sourceOverride || stockPalStateDir();
  if (!dir) throw new Error('No stock PAL installation was found to import from.');
  const kv = readStockKv(dir);
  const imported: string[] = [];
  const srcSettings = (kv.get('settings') || {}) as Record<string, any>;
  const dstSettings = store.get<Record<string, any>>('settings', {});
  let settingsChanged = false;
  if (options.personality && typeof srcSettings.personality === 'string') {
    dstSettings.personality = srcSettings.personality;
    settingsChanged = true;
    imported.push('personality');
  }
  if (options.ollamaHost && typeof srcSettings.ollama?.host === 'string') {
    dstSettings.ollama = { ...(dstSettings.ollama || {}), host: srcSettings.ollama.host };
    settingsChanged = true;
    imported.push('ollamaHost');
  }
  if (settingsChanged) store.set('settings', dstSettings);
  if (options.presets) {
    const src = (kv.get('behaviorPresets') || {}) as { items?: any[] };
    if (Array.isArray(src.items) && src.items.length) {
      const existing = store.get<{ revision?: string; items?: any[] }>('behaviorPresets', { revision: '0', items: [] });
      const seen = new Set((existing.items || []).map((i: any) => i.id));
      const merged = [...(existing.items || []), ...src.items.filter((i: any) => i?.id && !seen.has(i.id))];
      store.set('behaviorPresets', { revision: String(Date.now()), items: merged });
      imported.push(`behaviorPresets:${merged.length - (existing.items || []).length}`);
    }
  }
  if (options.recipes) {
    const src = kv.get('recipes');
    if (Array.isArray(src) && src.length) {
      const existing = store.get<any[]>('recipes', []);
      const seen = new Set(existing.map(r => `${r.id}@${r.version}`));
      const added = src.filter((r: any) => r?.id && !seen.has(`${r.id}@${r.version}`));
      store.set('recipes', [...existing, ...added]);
      imported.push(`recipes:${added.length}`);
    }
  }
  return { imported, sourceDir: dir };
}
