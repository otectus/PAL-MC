/**
 * One authorization decision, from a named target to delivery.
 *
 * A target a model, tool server or phone names is only ever compared with what the user already approved: this
 * conversation's workspace folders, its project's links and the project folder itself. Every one of them that covers
 * the target counts, so the strictest sharing choice wins whatever the order they were added in, and one that was
 * replaced on disk refuses instead of being skipped. A stricter folder below the target is left out of the read, or
 * restricts its result.
 *
 * What a refused caller sees never repeats a path, a label or a project name it may not know. The exact reason stays
 * on this computer under a short-lived reference.
 */
import { randomUUID } from 'node:crypto';
import type { Core } from '../core.ts';
import type { Session } from '../types.ts';
import { routeAllowed, routeLabels, strictest, type DestinationPolicy, type ProcessingRoute } from '../tools/contracts.ts';
import { ownerControlled } from '../authority.ts';
import { isInside } from '../paths.ts';
import { excludedInside, forbiddenRoot, sessionRoute } from '../workspace/policy.ts';
import { identifyTarget, type Identity, type ReadScope } from './reader.ts';

export type DenialCode = 'UNAUTHORIZED_TARGET' | 'DESTINATION_POLICY_BLOCKED' | 'MINECRAFT_DISABLED' | 'LINK_UNAVAILABLE' | 'TARGET_SELECTION_REQUIRED' | 'ACCESS_CHANGED' | 'PAL_PAUSED' | 'NOT_AVAILABLE';
export type McDeniedPayload = { schemaVersion: 1; deterministic: true; status: 'denied'; code: DenialCode; reason: string; remediation: string; reference?: string };
const wording: Record<DenialCode, [string, string]> = {
  UNAUTHORIZED_TARGET: ['That target is not one of this conversation’s workspace folders or linked Minecraft targets, or it does not exist.', 'Ask the user to link the Minecraft folder read-only from the Minecraft pane, or to add it as a workspace folder.'],
  DESTINATION_POLICY_BLOCKED: ['A target needed for this check may not be shared with this conversation’s model.', 'The user can inspect it locally in the Minecraft pane, switch to a permitted model, or change where that target may be processed.'],
  MINECRAFT_DISABLED: ['Minecraft workspace tools are disabled in Settings.', 'Enable Minecraft tools in Settings › Application.'],
  LINK_UNAVAILABLE: ['A linked target needed for this check is missing or was replaced on disk, so it was not read.', 'Ask the user to link the Minecraft target again in the Minecraft pane.'],
  TARGET_SELECTION_REQUIRED: ['More than one linked Minecraft target could be meant, or none is linked.', 'Ask the user to choose the target in the Minecraft pane, or name one of this conversation’s targets explicitly.'],
  ACCESS_CHANGED: ['Permission for a target changed while it was being read, so the result was discarded.', 'Run the check again under the current permissions.'],
  PAL_PAUSED: ['PAL is paused, so Minecraft tools do not run.', 'Resume PAL to continue.'],
  NOT_AVAILABLE: ['Minecraft tools are not available in this conversation.', 'Use a saved conversation in a Minecraft project that the desktop or an owner phone controls.'],
};
/** A refusal. `detail` is for this computer only; nothing serializes it. */
export class McDenied extends Error {
  readonly code: DenialCode; readonly detail: string;
  constructor(code: DenialCode, detail = '') { super(wording[code][0]); this.name = 'McDenied'; this.code = code; this.detail = detail; }
}

/** Exact reasons for refusals, kept briefly and only in memory, for the person at this computer. */
export class Denials {
  private readonly kept = new Map<string, { at: number; code: DenialCode; detail: string; sessionId: string }>();
  now: () => number = Date.now;
  payload(error: McDenied, sessionId: string): McDeniedPayload {
    const [reason, remediation] = wording[error.code], base = { schemaVersion: 1 as const, deterministic: true as const, status: 'denied' as const, code: error.code, reason, remediation };
    if (!error.detail) return base;
    const reference = 'mcd-' + randomUUID().slice(0, 8); this.prune();
    this.kept.set(reference, { at: this.now(), code: error.code, detail: error.detail, sessionId });
    return { ...base, reference };
  }
  get(reference: unknown) { this.prune(); const found = typeof reference === 'string' ? this.kept.get(reference) : undefined; if (!found) throw new Error('That Minecraft refusal is no longer kept'); return { reference, code: found.code, detail: found.detail, sessionId: found.sessionId, at: found.at }; }
  forget(sessionId: string) { for (const [key, value] of this.kept) if (value.sessionId === sessionId) this.kept.delete(key); }
  private prune() { const limit = this.now() - 10 * 60_000; for (const [key, value] of this.kept) if (value.at < limit || this.kept.size > 100) this.kept.delete(key); }
}

export type AccessSource = { kind: 'root' | 'link' | 'project'; id: string; revision: number; policy: DestinationPolicy };
/** What a caller asks for: a path, a link, or both meaning the same place. */
export type TargetRequest = { path?: string; linkId?: string };
export type TargetAccess = { request: TargetRequest; scope: ReadScope; policy: DestinationPolicy; sources: AccessSource[] };

/** Whether Minecraft tools may be offered to, and run for, this conversation right now; '' when they may. */
export function eligibility(core: Core, session: Session): DenialCode | '' {
  if (!core.minecraft?.isEnabled()) return 'MINECRAFT_DISABLED';
  if (core.settings.paused) return 'PAL_PAUSED';
  if (session.temporary || core.store.temporary(session.id) || !ownerControlled(session) || !core.minecraft.isMinecraftSessionSync(session.cwd)) return 'NOT_AVAILABLE';
  return '';
}

/** Where this conversation's model works. A command-line provider is a hosted service. */
export async function accessRoute(core: Core, session: Session, signal?: AbortSignal): Promise<ProcessingRoute> {
  if (session.provider === 'codex' || session.provider === 'claude' || session.provider === 'antigravity') return 'cloud';
  return (await sessionRoute(session, core.settings, signal, core.chatConnections.endpoint(session))).route;
}
const stricter = (inner: DestinationPolicy, outer: DestinationPolicy) => outer.cloud && !inner.cloud || (outer.remote || outer.cloud) && !(inner.remote || inner.cloud);

/** PAL's own state and credential folders below a target are never part of what it covers. */
async function privateInside(path: string): Promise<Identity[]> {
  const found = await Promise.all(excludedInside(path).map(rel => identifyTarget(path + '/' + rel).catch(() => null)));
  return found.filter(item => item !== null).map(({ dev, ino }) => ({ dev, ino }));
}
/** A target the person at this computer chose: no sharing decision, but the same pins and private folders. */
export async function localTarget(core: Core, request: TargetRequest, cwd?: string): Promise<TargetAccess> {
  const links = core.minecraft.links, chosen = request.linkId ? links.get(request.linkId) : null;
  if (request.linkId && !chosen) throw new Error('Linked Minecraft target no longer exists');
  const named = request.path ?? chosen?.targetPath;
  if (typeof named !== 'string' || !named || named.includes('\0')) throw new Error('Choose a valid target path to inspect');
  if (!named.startsWith('/')) throw new Error('Name the target by its full path');
  const grant = chosen || (cwd ? links.findForPair(cwd, named) : null);
  if (grant) await links.assertAvailable(grant);
  const target = await identifyTarget(named), forbidden = forbiddenRoot(target.path);
  if (forbidden) throw new Error(forbidden);
  if (chosen && !isInside(chosen.targetPath, target.path)) throw new Error('That folder is not inside the chosen link');
  return { request, scope: { ...target, exclude: await privateInside(target.path) }, policy: { remote: false, cloud: false }, sources: [] };
}

/** Decides what this conversation may read for one request, or throws a refusal. */
export async function authorize(core: Core, session: Session, request: TargetRequest, route: ProcessingRoute): Promise<TargetAccess> {
  const links = core.minecraft.links, chosen = request.linkId ? links.get(request.linkId) : null;
  const project = session.cwd ? await identifyTarget(session.cwd).catch(() => null) : null;
  if (request.linkId && (!chosen || !project || chosen.sourceCwd !== project.path)) throw new McDenied('UNAUTHORIZED_TARGET', `Link ${request.linkId} does not belong to this conversation’s project.`);
  const named = request.path ?? chosen?.targetPath;
  if (!named || !named.startsWith('/') || named.includes('\0')) throw new McDenied('UNAUTHORIZED_TARGET', 'The target was not named by its full path.');
  const target = await identifyTarget(named).catch(() => null);
  if (!target) throw new McDenied(chosen ? 'LINK_UNAVAILABLE' : 'UNAUTHORIZED_TARGET', `Not found or not accessible: ${named}`);
  if (chosen && !isInside(chosen.targetPath, target.path)) throw new McDenied('UNAUTHORIZED_TARGET', `${named} is not inside the chosen link.`);

  if (forbiddenRoot(target.path)) throw new McDenied('UNAUTHORIZED_TARGET', `${target.path} is a private location.`);
  const sources: AccessSource[] = [], exclude: Identity[] = await privateInside(target.path), below: { policy: DestinationPolicy; identity: Identity }[] = [];
  const consider = async (kind: 'root' | 'link', id: string, revision: number, place: string, policy: DestinationPolicy, current: () => Promise<boolean>, identity: Identity) => {
    if (isInside(place, target.path)) {
      if (!await current()) throw new McDenied(kind === 'link' ? 'LINK_UNAVAILABLE' : 'UNAUTHORIZED_TARGET', `${place} is missing or was replaced on disk.`);
      sources.push({ kind, id, revision, policy });
    } else if (isInside(target.path, place)) below.push({ policy, identity });
  };
  for (const root of core.workbench.roots.list(session.id))
    await consider('root', root.id, root.revision, root.path, root.policy.destinations, async () => { const now = await identifyTarget(root.path).catch(() => null); return !!now && now.path === root.path && now.dev === root.dev && now.ino === root.ino; }, { dev: root.dev, ino: root.ino });
  for (const grant of project ? await links.list(project.path, false) : [])
    await consider('link', grant.id, grant.revision || 1, grant.targetPath, grant.policy, async () => await links.verify(grant) === 'available', { dev: grant.dev, ino: grant.ino });
  // The project folder itself, unless a folder or link above already says how it may be shared.
  if (!sources.length && project && isInside(project.path, target.path)) sources.push({ kind: 'project', id: project.path, revision: 0, policy: { remote: true, cloud: true } });
  if (!sources.length) throw new McDenied('UNAUTHORIZED_TARGET', `${target.path} is outside this conversation’s folders and links.`);

  let policy = strictest(...sources.map(source => source.policy));
  if (!routeAllowed(route, policy)) throw new McDenied('DESTINATION_POLICY_BLOCKED', `${target.path} does not allow processing on ${routeLabels[route]}.`);
  for (const item of below) if (stricter(item.policy, policy)) { if (routeAllowed(route, item.policy)) policy = strictest(policy, item.policy); else exclude.push(item.identity); }
  exclude.sort((a, b) => (a.dev + a.ino).localeCompare(b.dev + b.ino));
  return { request, scope: { path: target.path, file: target.file, dev: target.dev, ino: target.ino, exclude }, policy, sources };
}

/** Repeats the decision just before a result leaves PAL. A narrower answer, or a different folder, discards it. */
export async function recheck(core: Core, sessionId: string, targets: TargetAccess[], signal?: AbortSignal): Promise<DestinationPolicy> {
  const session = core.store.session(sessionId), blocked = eligibility(core, session); if (blocked) throw new McDenied(blocked);
  const route = await accessRoute(core, session, signal), policies: DestinationPolicy[] = [];
  for (const target of targets) {
    const now = await authorize(core, session, target.request, route), known = new Set(target.scope.exclude.map(item => item.dev + ':' + item.ino));
    if (now.scope.path !== target.scope.path || now.scope.dev !== target.scope.dev || now.scope.ino !== target.scope.ino || now.scope.exclude.some(item => !known.has(item.dev + ':' + item.ino)))
      throw new McDenied('ACCESS_CHANGED', `${target.scope.path} changed while it was read.`);
    policies.push(now.policy, target.policy);
  }
  return strictest(...policies);
}
