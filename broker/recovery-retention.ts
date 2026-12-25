/**
 * What a restore does with everything this computer keeps. The preview and the staging both read this list, so the
 * review can only promise what the restore does. A backup supplies conversations and memory; it never supplies
 * keys, phones, folder access or anything else that grants authority. That stays from this computer or is reset.
 */
import { lstat, readdir, copyFile } from 'node:fs/promises';
import { chmodSync, constants } from 'node:fs';
import { join } from 'node:path';
import { privateDir } from './paths.ts';
import type { Store } from './store.ts';
import { RemoteStore } from './remote/store.ts';

export type Kept = {
  /** How the review names it. */
  label: string;
  meta?: string[]; tables?: [name: string, columns: string][];
  /** Private files, relative to the state folder. */
  files?: string[]; folders?: string[];
  /** Kept only while the current memory stays, because it refers to it. */
  withMemory?: true;
  count?: (store: Store) => number;
};
const rows = (store: Store, table: string, where = '') => store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) ? Number(store.db.prepare(`SELECT count(*) AS n FROM ${table} ${where}`).get()?.n || 0) : 0;
export const retained: Kept[] = [
  { label: 'settings, styles and setups', meta: ['behaviorPresets', 'setups', 'desktopProfilePrevious', 'navigation', 'usage.policy', 'codeContext'] },
  { label: 'connections and API keys', meta: ['chatConnectionsMigrated', 'defaultProviderReferences', 'providerSchemaVersion', 'providerImportMigrations', 'providerManifests.v1'], tables: [['provider_connections', 'id,kind,revision,data']],
    files: ['credentials/provider-credentials.json', 'credentials/image-connection-secrets.json'], count: store => rows(store, 'provider_connections') },
  { label: 'paired phones and this computer’s identity for them', meta: ['remoteSchema', 'remoteConfig', 'remoteDesktopId', 'remoteWakeKey', 'remoteCursorKey', 'remoteLineage'],
    // Command records keep a phone from repeating an action after the restore; the audit stays complete.
    tables: [['remote_devices', 'id,data'], ['remote_commands', 'device,id,digest,method,data,time'], ['remote_audit', 'seq,time,data']], folders: ['remote-identity'], count: store => rows(store, 'remote_devices', "WHERE json_extract(data,'$.revokedAt') IS NULL") },
  { label: 'tool servers, custom tools and their secrets', files: ['credentials/extension-secrets.json', 'credentials/custom-tool-secrets.json'] },
  { label: 'skills and recipes', meta: ['skills.versions', 'skills.revision', 'workflow:recipe-definitions'], folders: ['skills/objects', 'media/workflows'], count: store => store.get<any[]>('skills.versions', []).length },
  { label: 'spending records', tables: [['usage_records', 'id,session_id,operation_id,time,data']] },
  { label: 'Minecraft links, choices and profile', tables: [['mc_links', ''], ['mc_selections', ''], ['mc_pins', ''], ['mc_release', '']], files: ['minecraft-profile.json', 'minecraft-profile.previous.json'], count: store => rows(store, 'mc_links') },
  { label: 'forgetting records', meta: ['memory-pending-erasure', 'graph-memory-migrated'] },
  { label: 'knowledge collections', meta: ['knowledge:collections', 'knowledge:bindings', 'knowledge:collection-ingestions'], folders: ['knowledge-sources'], withMemory: true, count: store => store.get<any[]>('knowledge:collections', []).length },
];
/** Authority and work in progress that a restore always ends. */
export const reset = ['workspace folder access', 'pending file changes', 'running or queued work', 'approvals and temporary grants', 'open terminals', 'pairing codes that were not used yet'];
const applies = (item: Kept, memoryStays: boolean) => memoryStays || !item.withMemory;

export function retentionSummary(store: Store, memoryStays: boolean) {
  const keeps = retained.filter(item => applies(item, memoryStays)).map(item => ({ label: item.label, ...(item.count ? { count: item.count(store) } : {}) }));
  const resets = [...reset, ...retained.filter(item => !applies(item, memoryStays)).map(item => item.label + ' (add them again; memory comes from the backup)')];
  return { keeps, resets };
}
/** Copies the retained rows of the serving profile into the staged one. */
export function retainRecords(from: Store, to: Store, memoryStays: boolean) {
  // The gateway creates its own tables; the staged profile needs them before their rows arrive.
  if (rows(from, 'remote_devices') + rows(from, 'remote_audit') + (from.get('remoteSchema', 0) ? 1 : 0)) new RemoteStore(to);
  const columnsOf = (store: Store, table: string) => store.db.prepare(`PRAGMA table_info(${table})`).all().map(row => String(row.name));
  to.transaction(() => {
    for (const item of retained) {
      if (!applies(item, memoryStays)) continue;
      for (const key of item.meta || []) { const value = from.get<unknown>(key, undefined); if (value !== undefined) to.set(key, value); }
      for (const [table, listed] of item.tables || []) {
        const source = columnsOf(from, table), target = columnsOf(to, table);
        // Every column both sides have: a column added later is carried without editing this list.
        const columns = (listed ? listed.split(',') : source).filter(name => source.includes(name) && target.includes(name));
        if (!columns.length) { if (source.length) throw new Error(`The restored profile has no place for ${item.label}`); continue; }
        to.db.exec(`DELETE FROM ${table}`);
        const insert = to.db.prepare(`INSERT INTO ${table}(${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`);
        for (const row of from.db.prepare(`SELECT ${columns.join(',')} FROM ${table}`).iterate()) insert.run(...columns.map(column => row[column] as any));
      }
    }
  });
}
/** Copies regular, owner-private files only; links and foreign files stay behind. */
async function carry(from: string, to: string, depth = 0): Promise<void> {
  let info; try { info = await lstat(from); } catch (error: any) { if (error.code === 'ENOENT') return; throw error; }
  if (info.uid !== process.getuid?.()) return;
  if (info.isDirectory()) { if (depth > 6) throw new Error('A folder to keep is nested too deeply'); privateDir(to); for (const name of await readdir(from)) await carry(join(from, name), join(to, name), depth + 1); return; }
  if (!info.isFile()) return;
  privateDir(join(to, '..')); await copyFile(from, to, constants.COPYFILE_EXCL); chmodSync(to, 0o600);
}
export async function retainFiles(from: string, to: string, memoryStays: boolean) {
  for (const item of retained) if (applies(item, memoryStays)) for (const name of [...item.files || [], ...item.folders || []]) await carry(join(from, name), join(to, name));
}
