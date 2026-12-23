/**
 * Scoped, read-only Minecraft workspace LinkGrants persisted in `mc_links`.
 *
 * Security & privacy invariants (PAL_Minecraft_Plan.md §3.2 & Decision #3):
 *  - Every link is strictly `access: 'read_only'` — never grants write permissions.
 *  - Refuses `forbiddenRoot()` targets (credentials, browser profiles, PAL state, `/`).
 *  - Pins `(dev, ino)` on link creation and re-verifies on every read; refuses replaced targets.
 *  - Default destination policy inherits the active session's provider trust on creation:
 *      * Hosted/cloud sessions (Codex, Claude, AntiGravity, hosted APIs, Ollama Cloud) -> `{ remote: true, cloud: true }`
 *      * Local Ollama, local compatible endpoint, or offline/no session -> `localOnly` (`{ remote: false, cloud: false }`)
 *    Users can override on creation or toggle per-link `localOnly` at any time.
 */
import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import type { Store } from '../store.ts';
import type { Session, Settings } from '../types.ts';
import { isApiProvider } from '../provider-catalog.ts';
import { localOnly, type DestinationPolicy } from '../tools/contracts.ts';
import { addPrivateLocation, forbiddenRoot } from '../workspace/policy.ts';
import { detectMinecraftTarget } from './detect.ts';
import type { LinkGrant, TargetKind } from './types.ts';

type StoredLinkMeta = {
  policy: DestinationPolicy;
  targetKind: TargetKind;
  label: string;
};

type LinkRow = {
  id: string;
  source_cwd: string;
  target_path: string;
  dev: number;
  ino: number;
  policy_json: string;
  created: number;
  updated: number;
};

export function defaultLinkPolicyForSession(session?: Session | null, settings?: Settings): DestinationPolicy {
  if (!session) return { ...localOnly };
  if (session.provider === 'codex' || session.provider === 'claude' || session.provider === 'antigravity') {
    return { remote: true, cloud: true };
  }
  if (session.provider === 'compatible') {
    const proc = settings?.compatible?.processing;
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

function rowToGrant(row: LinkRow): LinkGrant {
  const meta = parseMeta(row.policy_json, row.target_path);
  return {
    id: row.id,
    sourceCwd: row.source_cwd,
    targetPath: row.target_path,
    dev: Number(row.dev),
    ino: Number(row.ino),
    access: 'read_only',
    policy: meta.policy,
    targetKind: meta.targetKind,
    label: meta.label,
    created: Number(row.created),
    updated: Number(row.updated),
  };
}

export class MinecraftLinks {
  store: Store;
  constructor(store: Store) {
    this.store = store;
    addPrivateLocation(store.directory);
  }

  async add(params: {
    sourceCwd: string;
    targetPath: string;
    policy?: DestinationPolicy;
    label?: string;
    session?: Session | null;
    settings?: Settings;
  }): Promise<LinkGrant> {
    if (typeof params.sourceCwd !== 'string' || !params.sourceCwd || params.sourceCwd.includes('\0')) {
      throw new Error('Choose a valid source project folder');
    }
    if (typeof params.targetPath !== 'string' || !params.targetPath || params.targetPath.includes('\0')) {
      throw new Error('Choose a valid target folder or pack archive');
    }

    const sourceCwd = await realpath(params.sourceCwd);
    const sourceStat = await stat(sourceCwd);
    if (!sourceStat.isDirectory()) throw new Error('Source project path must be a directory');

    const targetPath = await realpath(params.targetPath);
    const forbidden = forbiddenRoot(targetPath);
    if (forbidden) throw new Error(forbidden);

    const targetStat = await stat(targetPath);
    if (!targetStat.isDirectory()) {
      const ext = extname(targetPath).toLowerCase();
      if (!targetStat.isFile() || (ext !== '.mrpack' && ext !== '.zip')) {
        throw new Error('Linked Minecraft target must be a directory or a .mrpack/.zip archive');
      }
    }

    const identity = await detectMinecraftTarget(targetPath);
    const policy = params.policy !== undefined
      ? validPolicy(params.policy)
      : defaultLinkPolicyForSession(params.session, params.settings);
    const label = (typeof params.label === 'string' && params.label.trim().slice(0, 120))
      || identity.displayName
      || basename(targetPath);

    const now = Date.now();
    const dev = Number(targetStat.dev);
    const ino = Number(targetStat.ino);
    const metaJson = JSON.stringify({ policy, targetKind: identity.kind, label } satisfies StoredLinkMeta);

    const existing = this.store.db
      .prepare('SELECT * FROM mc_links WHERE source_cwd = ? AND target_path = ?')
      .get(sourceCwd, targetPath) as LinkRow | undefined;

    if (existing) {
      this.store.db
        .prepare('UPDATE mc_links SET dev = ?, ino = ?, policy_json = ?, updated = ? WHERE id = ?')
        .run(dev, ino, metaJson, now, existing.id);
      return {
        ...rowToGrant({ ...existing, dev, ino, policy_json: metaJson, updated: now }),
        status: 'available',
      };
    }

    const id = randomUUID();
    this.store.db
      .prepare('INSERT INTO mc_links (id, source_cwd, target_path, dev, ino, policy_json, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, sourceCwd, targetPath, dev, ino, metaJson, now, now);

    return {
      id,
      sourceCwd,
      targetPath,
      dev,
      ino,
      access: 'read_only',
      policy,
      targetKind: identity.kind,
      label,
      created: now,
      updated: now,
      status: 'available',
    };
  }

  async verify(grant: LinkGrant): Promise<'available' | 'missing' | 'replaced'> {
    try {
      const real = await realpath(grant.targetPath);
      if (real !== grant.targetPath) return 'replaced';
      const info = await stat(real);
      if (Number(info.dev) !== grant.dev || Number(info.ino) !== grant.ino) return 'replaced';
      return 'available';
    } catch (error: any) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return 'missing';
      return 'replaced';
    }
  }

  async assertAvailable(grant: LinkGrant): Promise<void> {
    const status = await this.verify(grant);
    if (status === 'missing') {
      throw new Error(`Linked Minecraft target is missing: ${grant.targetPath}`);
    }
    if (status === 'replaced') {
      throw new Error(`Linked Minecraft target was replaced on disk (device/inode changed) and was refused for safety: ${grant.targetPath}. Re-link it explicitly to continue.`);
    }
  }

  get(id: string): LinkGrant | null {
    if (typeof id !== 'string' || !id) return null;
    const row = this.store.db.prepare('SELECT * FROM mc_links WHERE id = ?').get(id) as LinkRow | undefined;
    return row ? rowToGrant(row) : null;
  }

  findForPair(sourceCwd: string, targetPath: string): LinkGrant | null {
    const row = this.store.db
      .prepare('SELECT * FROM mc_links WHERE source_cwd = ? AND target_path = ?')
      .get(sourceCwd, targetPath) as LinkRow | undefined;
    return row ? rowToGrant(row) : null;
  }

  async list(sourceCwd?: string, checkStatus = true): Promise<LinkGrant[]> {
    let resolvedSource = sourceCwd;
    if (sourceCwd) {
      try { resolvedSource = await realpath(sourceCwd); } catch {}
    }
    const rows = (resolvedSource
      ? this.store.db.prepare('SELECT * FROM mc_links WHERE source_cwd = ? ORDER BY updated DESC, created DESC').all(resolvedSource)
      : this.store.db.prepare('SELECT * FROM mc_links ORDER BY updated DESC, created DESC').all()) as LinkRow[];
    const grants = rows.map(rowToGrant);
    if (!checkStatus) return grants;
    return await Promise.all(grants.map(async grant => ({ ...grant, status: await this.verify(grant) })));
  }

  count(): number {
    const row = this.store.db.prepare('SELECT count(*) AS n FROM mc_links').get() as { n: number };
    return Number(row?.n || 0);
  }

  setPolicy(id: string, policyInput: DestinationPolicy): LinkGrant {
    const policy = validPolicy(policyInput);
    const row = this.store.db.prepare('SELECT * FROM mc_links WHERE id = ?').get(id) as LinkRow | undefined;
    if (!row) throw new Error('Linked Minecraft target no longer exists');
    const meta = parseMeta(row.policy_json, row.target_path);
    const nextMetaJson = JSON.stringify({ ...meta, policy } satisfies StoredLinkMeta);
    const now = Date.now();
    this.store.db.prepare('UPDATE mc_links SET policy_json = ?, updated = ? WHERE id = ?').run(nextMetaJson, now, id);
    return rowToGrant({ ...row, policy_json: nextMetaJson, updated: now });
  }

  remove(id: string): LinkGrant | null {
    const row = this.store.db.prepare('SELECT * FROM mc_links WHERE id = ?').get(id) as LinkRow | undefined;
    if (!row) return null;
    this.store.db.prepare('DELETE FROM mc_links WHERE id = ?').run(id);
    return rowToGrant(row);
  }
}
