/**
 * Scoped, read-only Minecraft workspace LinkGrants persisted in `mc_links`.
 *
 * Security & privacy invariants (PAL_Minecraft_Plan.md §3.2 & Decision #3):
 *  - Every link is strictly `access: 'read_only'` — never grants write permissions.
 *  - Refuses `forbiddenRoot()` targets (credentials, browser profiles, PAL state, `/`).
 *  - Pins the device and inode of the target and of the project it was linked from, losslessly, and re-verifies
 *    both before every read; a replaced target is refused and a relocated project asks for a new link.
 *  - Default destination policy inherits the active session's provider trust on creation:
 *      * Hosted/cloud sessions (Codex, Claude, AntiGravity, hosted APIs, Ollama Cloud) -> `{ remote: true, cloud: true }`
 *      * Local Ollama, local compatible endpoint, or offline/no session -> `localOnly` (`{ remote: false, cloud: false }`)
 *    Users can override on creation or toggle per-link `localOnly` at any time.
 */
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { basename, extname, isAbsolute } from 'node:path';
import type { Store } from '../store.ts';
import type { Session, Settings } from '../types.ts';
import { isApiProvider } from '../provider-catalog.ts';
import { localOnly, type DestinationPolicy } from '../tools/contracts.ts';
import { addPrivateLocation, forbiddenRoot, isInside } from '../workspace/policy.ts';
import { detectMinecraftTarget } from './detect.ts';
import { identifyTarget } from './reader.ts';
import type { LinkGrant, TargetKind } from './types.ts';

type StoredLinkMeta = { policy: DestinationPolicy; targetKind: TargetKind; label: string };
type LinkRow = {
  id: string; source_cwd: string; target_path: string; dev_id: string | null; ino_id: string | null; source_dev: string | null; source_ino: string | null;
  revision: number; policy_json: string; created: number; updated: number;
};
type Endpoint = { processing?: string } | undefined;

/** What a new link shares when the user made no choice: no further than this conversation's model already runs. */
export function defaultLinkPolicyForSession(session?: Session | null, settings?: Settings, endpoint: Endpoint = settings?.compatible): DestinationPolicy {
  if (!session) return { ...localOnly };
  if (session.provider === 'codex' || session.provider === 'claude' || session.provider === 'antigravity') {
    return { remote: true, cloud: true };
  }
  if (session.provider === 'compatible') {
    const proc = endpoint?.processing;
    if (proc === 'cloud') return { remote: true, cloud: true };
    if (proc === 'remote') return { remote: true, cloud: false };
    return { ...localOnly };
  }
  if (isApiProvider(session.provider)) {
    return { remote: true, cloud: true };
  }
  if (session.provider === 'ollama') {
    if (/:cloud$/i.test(session.model || '') || /-cloud$/i.test(session.model || '')) {
      return { remote: true, cloud: true };
    }
    const host = session.ollama?.host || settings?.ollama?.host || 'http://127.0.0.1:11434';
    try {
      const hostname = new URL(host).hostname.replace(/^\[|\]$/g, '');
      const loopback = hostname === 'localhost' || hostname === '::1' || /^127\./.test(hostname);
      if (!loopback) return { remote: true, cloud: false };
    } catch {}
    return { ...localOnly };
  }
  return { ...localOnly };
}

/** The three places a target may be processed, narrowest first, as both clients offer them. */
export const linkSharingChoices = [
  { id: 'local', label: 'This computer only', policy: { remote: false, cloud: false }, note: 'Models running on this computer may read reports from this target. Your own servers and hosted services may not.' },
  { id: 'server', label: 'Also your own server', policy: { remote: true, cloud: false }, note: 'Models on a server you set up yourself may read reports from this target too. Hosted services may not.' },
  { id: 'hosted', label: 'Also hosted services', policy: { remote: true, cloud: true }, note: 'Any model a conversation uses, including Codex, Claude and cloud APIs, may read reports from this target.' },
];

function validPolicy(input: unknown): DestinationPolicy {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Link destination policy must specify boolean remote and cloud flags');
  }
  const obj = input as Record<string, unknown>;
  if (typeof obj.remote !== 'boolean' || typeof obj.cloud !== 'boolean') {
    throw new Error('Link destination policy must specify boolean remote and cloud flags');
  }
  return { remote: obj.remote, cloud: obj.cloud };
}

function parseMeta(raw: string, fallbackTargetPath: string): StoredLinkMeta {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.policy && typeof parsed.policy.cloud === 'boolean') {
      return {
        policy: { remote: !!parsed.policy.remote, cloud: !!parsed.policy.cloud },
        targetKind: parsed.targetKind || 'general_folder',
        label: typeof parsed.label === 'string' && parsed.label ? parsed.label : basename(fallbackTargetPath),
      };
    }
    if (parsed && typeof parsed === 'object' && typeof parsed.cloud === 'boolean') {
      return {
        policy: { remote: !!parsed.remote, cloud: !!parsed.cloud },
        targetKind: 'general_folder',
        label: basename(fallbackTargetPath),
      };
    }
  } catch {}
  return { policy: { ...localOnly }, targetKind: 'general_folder', label: basename(fallbackTargetPath) };
}

const columns = 'id,source_cwd,target_path,dev_id,ino_id,source_dev,source_ino,revision,policy_json,created,updated';
function rowToGrant(row: LinkRow, selected?: string | null): LinkGrant {
  const meta = parseMeta(row.policy_json, row.target_path);
  return {
    id: row.id, sourceCwd: row.source_cwd, targetPath: row.target_path, dev: row.dev_id || '', ino: row.ino_id || '', access: 'read_only',
    policy: meta.policy, targetKind: meta.targetKind, label: meta.label, created: Number(row.created), updated: Number(row.updated), revision: Number(row.revision),
    ...(selected ? { selected: selected === row.id } : {}),
  };
}
export type LinkStatus = NonNullable<LinkGrant['status']>;
const coded = (code: string, message: string) => Object.assign(new Error(message), { code });

export class MinecraftLinks {
  store: Store;
  constructor(store: Store) { this.store = store; addPrivateLocation(store.directory); }
  private row(id: string) { return this.store.db.prepare(`SELECT ${columns} FROM mc_links WHERE id=?`).get(id) as LinkRow | undefined; }
  private canonical(path: string) { try { return realpathSync(path); } catch { return path; } }

  async add(params: { sourceCwd: string; targetPath: string; policy?: DestinationPolicy; label?: string; session?: Session | null; settings?: Settings; endpoint?: Endpoint }): Promise<LinkGrant> {
    const location = (value: unknown, what: string) => {
      if (typeof value !== 'string' || !value || value.includes('\0') || value.length > 4096) throw new Error(what);
      if (!isAbsolute(value)) throw new Error(what + ' by its full path');
      return value;
    };
    location(params.sourceCwd, 'Choose a valid source project folder'); location(params.targetPath, 'Choose a valid target folder or pack archive');
    const source = await identifyTarget(params.sourceCwd);
    if (source.file) throw new Error('Source project path must be a directory');
    const targetPath = await realpath(params.targetPath), forbidden = forbiddenRoot(targetPath);
    if (forbidden) throw new Error(forbidden);
    const target = await identifyTarget(targetPath);
    if (target.file && !['.mrpack', '.zip'].includes(extname(targetPath).toLowerCase())) throw new Error('Linked Minecraft target must be a directory or a .mrpack/.zip archive');
    const identity = await detectMinecraftTarget({ ...target, exclude: [] });
    const policy = params.policy !== undefined ? validPolicy(params.policy) : defaultLinkPolicyForSession(params.session, params.settings, params.endpoint);
    const label = (typeof params.label === 'string' && params.label.trim().slice(0, 120)) || identity.displayName || basename(targetPath);
    const now = Date.now(), data = JSON.stringify({ policy, targetKind: identity.kind, label } satisfies StoredLinkMeta);
    // One statement, so two requests for the same pair end as one link. Linking again renews both identities.
    this.store.db.prepare(`INSERT INTO mc_links (${columns},dev,ino) VALUES (?,?,?,?,?,?,?,1,?,?,?,?,?) ON CONFLICT(source_cwd,target_path) DO UPDATE SET
      dev_id=excluded.dev_id,ino_id=excluded.ino_id,source_dev=excluded.source_dev,source_ino=excluded.source_ino,revision=mc_links.revision+1,policy_json=excluded.policy_json,updated=excluded.updated,dev=excluded.dev,ino=excluded.ino`)
      .run(randomUUID(), source.path, target.path, target.dev, target.ino, source.dev, source.ino, data, now, now, Number(target.dev), Number(target.ino));
    return { ...this.findForPair(source.path, target.path)!, status: 'available' };
  }

  /** Whether the target, and the project it was linked from, are still the folders the user chose. */
  async verify(grant: LinkGrant): Promise<LinkStatus> {
    const row = this.row(grant.id);
    // Judge a grant the caller still holds by its own pin; a stored one also by its project.
    const pin = { dev: grant.dev, ino: grant.ino };
    if (!pin.dev || !pin.ino) return 'relink';
    try {
      const target = await identifyTarget(grant.targetPath);
      if (target.path !== grant.targetPath || target.dev !== pin.dev || target.ino !== pin.ino) return 'replaced';
    } catch (error: any) { return error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? 'missing' : 'replaced'; }
    if (row) {
      const source = await identifyTarget(row.source_cwd).catch(() => null);
      if (!source) return 'relink';
      // A link from before projects were pinned adopts the project it is first checked in.
      if (!row.source_dev || !row.source_ino) this.store.db.prepare('UPDATE mc_links SET source_dev=?,source_ino=? WHERE id=? AND source_dev IS NULL').run(source.dev, source.ino, row.id);
      else if (source.dev !== row.source_dev || source.ino !== row.source_ino) return 'relink';
    }
    return 'available';
  }
  async assertAvailable(grant: LinkGrant): Promise<void> {
    const status = await this.verify(grant);
    if (status === 'missing') throw coded('LINK_UNAVAILABLE', `Linked Minecraft target is missing: ${grant.targetPath}`);
    if (status === 'replaced') throw coded('LINK_UNAVAILABLE', `Linked Minecraft target was replaced on disk (device/inode changed) and was refused for safety: ${grant.targetPath}. Re-link it explicitly to continue.`);
    if (status === 'relink') throw coded('LINK_UNAVAILABLE', `The project folder or the recorded identity of this link changed: ${grant.targetPath}. Link it again to continue.`);
  }

  get(id: string): LinkGrant | null { const row = typeof id === 'string' && id ? this.row(id) : undefined; return row ? rowToGrant(row) : null; }
  findForPair(sourceCwd: string, targetPath: string): LinkGrant | null {
    const row = this.store.db.prepare(`SELECT ${columns} FROM mc_links WHERE source_cwd=? AND target_path=?`).get(this.canonical(sourceCwd), this.canonical(targetPath)) as LinkRow | undefined;
    return row ? rowToGrant(row) : null;
  }
  linked(sourceCwd: string) { return !!this.store.db.prepare('SELECT 1 FROM mc_links WHERE source_cwd=? LIMIT 1').get(sourceCwd); }
  /** Whether a path belongs to a target this project links. */
  reaches(sourceCwd: string, path: string) { return this.store.db.prepare('SELECT target_path FROM mc_links WHERE source_cwd=?').all(this.canonical(sourceCwd)).some(row => isInside(String(row.target_path), path)); }
  /** Oldest first, and never reordered by an edit: a permission change cannot change which pack is meant. */
  known(sourceCwd?: string): LinkGrant[] {
    const source = sourceCwd ? this.canonical(sourceCwd) : undefined;
    const rows = (source ? this.store.db.prepare(`SELECT ${columns} FROM mc_links WHERE source_cwd=? ORDER BY created,id`).all(source)
      : this.store.db.prepare(`SELECT ${columns} FROM mc_links ORDER BY source_cwd,created,id`).all()) as LinkRow[];
    const selections = new Map(this.store.db.prepare('SELECT source_cwd,link_id FROM mc_selections').all().map(row => [String(row.source_cwd), String(row.link_id)]));
    return rows.map(row => rowToGrant(row, selections.get(row.source_cwd)));
  }
  async list(sourceCwd?: string, checkStatus = true): Promise<LinkGrant[]> {
    const grants = this.known(sourceCwd); return checkStatus ? await Promise.all(grants.map(async grant => ({ ...grant, status: await this.verify(grant) }))) : grants;
  }
  count(): number { return Number(this.store.db.prepare('SELECT count(*) AS n FROM mc_links').get()?.n || 0); }

  /** Remembers which target the user means for this project until they choose another. */
  select(id: string): LinkGrant {
    const row = this.row(id); if (!row) throw new Error('Linked Minecraft target no longer exists');
    this.store.db.prepare('INSERT INTO mc_selections VALUES (?,?,?) ON CONFLICT(source_cwd) DO UPDATE SET link_id=excluded.link_id,updated=excluded.updated').run(row.source_cwd, row.id, Date.now());
    return rowToGrant(row, row.id);
  }
  /**
   * The target a request without one refers to: the user's selection, the authorized preference of the modding
   * profile, or the only suitable link. Several suitable links and no choice is an open question, not a guess.
   */
  async choose(sourceCwd: string, suitable: (grant: LinkGrant) => boolean = () => true, preferred?: string): Promise<{ grant: LinkGrant | null; choices: LinkGrant[] }> {
    const usable = (await this.list(sourceCwd, true)).filter(grant => grant.status === 'available' && suitable(grant));
    const wanted = preferred ? this.canonical(preferred) : '';
    const grant = usable.find(item => item.selected) || usable.find(item => wanted && item.targetPath === wanted) || (usable.length === 1 ? usable[0] : null);
    return { grant: grant || null, choices: usable };
  }

  setPolicy(id: string, input: DestinationPolicy): LinkGrant {
    const policy = validPolicy(input), row = this.row(id);
    if (!row) throw new Error('Linked Minecraft target no longer exists');
    const data = JSON.stringify({ ...parseMeta(row.policy_json, row.target_path), policy } satisfies StoredLinkMeta), now = Date.now();
    this.store.db.prepare('UPDATE mc_links SET policy_json=?,updated=?,revision=revision+1 WHERE id=?').run(data, now, id);
    return rowToGrant(this.row(id)!);
  }
  remove(id: string): LinkGrant | null {
    const row = this.row(id); if (!row) return null;
    this.store.transaction(() => {
      this.store.db.prepare('DELETE FROM mc_links WHERE id=?').run(id);
      this.store.db.prepare('DELETE FROM mc_selections WHERE link_id=?').run(id);
    });
    return rowToGrant(row);
  }
  /** Whether any link still covers a location, so a purge does not drop what another project uses. */
  covers(path: string) { return this.store.db.prepare('SELECT target_path FROM mc_links').all().some(row => isInside(String(row.target_path), path) || isInside(path, String(row.target_path))); }
}
