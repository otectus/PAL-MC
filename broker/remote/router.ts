import { apiModels } from '../api-providers.ts';
import { compactModels } from '../model-catalog.ts';
import { randomUUID, createHmac } from 'node:crypto';
import { realpath, readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { basename, relative } from 'node:path';
import { isInside } from '../paths.ts';
import { sessionTitle, type Core } from '../core.ts';
import type { Session, Approval, CompatibleEndpoint } from '../types.ts';
import { workbenchFamilies, type WorkbenchFamily } from '../tools/contracts.ts';
import { ordinarySettings, remoteError, busy } from '../execution.ts';
import type { RemoteExecution } from '../execution.ts';
import { quotaView } from '../quota.ts';
import { categoryEnabled, reviewComplete } from '../permissions.ts';
import { actionDefinitions, validateAction, applications, windows, audioStatus, mediaStatus, desktopAction } from '../desktop.ts';
import { ollamaHost, ollamaModels } from '../ollama.ts';
import { isApiProvider, providerTraits, type ProviderId } from '../provider-catalog.ts';
import { endpointOrigin } from '../compatible-endpoint.ts';
import { digest, bytesDigest } from './crypto.ts';
import type { Device, Project } from './store.ts';
import { RemoteStore } from './store.ts';
import { MediaStore } from './media.ts';
import { mobileMessage, mobilePage, mobilePart } from './transcript.ts';
import { Parity } from './parity.ts';
import { Captures } from './captures.ts';
import { dependencyReport } from '../dependencies.ts';
import { deviceRole, effectiveAccess, limitedControlled, ownerControlled, workingProfile, type DeviceRole } from '../authority.ts';
import { OwnerOps } from './owner.ts';
import { ownerOperations } from './owner-schemas.ts';
import { Transfers } from './transfers.ts';
import { TerminalOps } from '../terminal/remote.ts';
import { localTarget, type TargetRequest } from '../minecraft/access.ts';
import { projectReport } from '../minecraft/evidence.ts';
import { redactText } from '../minecraft/redact.ts';
import type { LinkGrant } from '../minecraft/types.ts';

const dependencyCategory: Record<string, string> = { grim: 'capture', satty: 'capture', wpctl: 'audio', busctl: 'media', 'gtk-launch': 'apps', 'xdg-open': 'files', hyprctl: 'windows' };

/** A phone with limited access sees which file is meant, not where this computer keeps it. */
const withoutLocations = (value: any, folders: string[]): any => typeof value === 'string' ? redactText(folders.reduce((text, folder) => text.replaceAll(folder, basename(folder)), value), value.length + 1)
  : Array.isArray(value) ? value.map(item => withoutLocations(item, folders)) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutLocations(item, folders)])) : value;

export class Router {
  core: Core; registry: RemoteStore; revoke: (id: string) => Promise<void>;
  actions = new Map<string, { deviceId: string; controller: AbortController; check: () => void }>();
  media: MediaStore;
  parity: Parity;
  captures: Captures;
  ownerOps: OwnerOps; transfers: Transfers; terminals: TerminalOps;
  wake!: import('./wake.ts').Wake;
  scopeReduced?: (id: string) => void;
  roleChange?: (params: unknown) => Device; roleReduced?: (id: string, wasOwner: boolean) => void;

  constructor(core: Core, registry: RemoteStore, revoke: (id: string) => Promise<void>) {
    this.core = core; this.registry = registry; this.revoke = revoke;
    this.media = new MediaStore(this); this.parity = new Parity(this); this.captures = new Captures(this);
    this.ownerOps = new OwnerOps(this); this.transfers = new Transfers(this); this.terminals = new TerminalOps(this);
  }
  abortActions(deviceId?: string) { for (const action of this.actions.values()) if (!deviceId || action.deviceId === deviceId) action.controller.abort(remoteError('AUTH_REVOKED', 'Remote action authority revoked.')); void this.captures.abort(deviceId); }
  recheckActions() { for (const action of this.actions.values()) try { action.check(); } catch (error) { action.controller.abort(error); } }
  current(device: Device) {
    const current = this.registry.live(device.id);
    if (current?.replacementPending) throw remoteError('PAIRING_PENDING', 'Desktop pairing replacement is still recovering. Reconnect shortly.');
    if (!current) throw remoteError('AUTH_REVOKED', 'Device access expired or was revoked.');
    if (!this.registry.config().enabled) throw remoteError('REMOTE_DISABLED', 'The owner disabled remote access.');
    if (current.scopeVersion !== device.scopeVersion) throw remoteError('SCOPE_CHANGED', 'Device grants changed. Reconnect to refresh.');
    return current;
  }
  require(device: Device, cap: string) { this.current(device); if (!device.caps.includes(cap)) throw remoteError('SCOPE_DENIED', 'This device is not granted ' + cap); }
  ollamaAllowed(device: Device, host: string) { if (this.ownerDevice(device)) return true; let wanted: string; try { wanted = ollamaHost(host); } catch { return false; } return (device.ollamaHosts || []).some(value => { try { return ollamaHost(value) === wanted; } catch { return false; } }); }

  compatibleRoute(session?: Session): { endpoint?: CompatibleEndpoint; name: string; revision: string; missing?: true } {
    if (session?.provider === 'compatible' && session.connectionId) {
      const connection = this.core.chatConnections.list().find(row => row.id === session.connectionId && row.kind === 'compatible');
      if (!connection?.compatible) return { name: '', revision: 'missing:' + session.connectionId, missing: true };
      return { endpoint: connection.compatible, name: connection.name, revision: `connection:${connection.id}:${connection.revision}` };
    }
    const endpoint = this.core.settings.compatible;
    return { ...(endpoint?.baseUrl ? { endpoint } : {}), name: endpoint?.label || '', revision: 'default:' + digest(endpoint || {}) };
  }
  role(device: Device): DeviceRole { return RemoteStore.effectiveRole(device); }
  owner(device: Device) { return this.role(device) === 'owner'; }
  ownerDevice(device: Device) { return deviceRole(device.role) === 'owner'; }

  projects(device: Device): Project[] {
    if (!this.ownerDevice(device)) return device.projects;
    const paths = new Set<string>(device.projects.map(project => project.path));
    const revisions = new Map(this.core.projects.list().map(project => [project.cwd, project.revision]));
    for (const path of revisions.keys()) paths.add(path);
    for (const session of this.core.store.sessions()) if (!session.temporary) paths.add(session.cwd);
    return [...paths].map(path => ({ ...this.projectFor(device, path), revision: revisions.get(path) || '0' }));
  }
  projectFor(device: Device, path: string): Project {
    const known = device.projects.find(project => project.path === path);
    if (known || !this.ownerDevice(device)) return known!;
    const bytes = createHmac('sha256', this.core.store.get('remoteCursorKey', '')).update('project\0' + path).digest().subarray(0, 16);
    bytes[6] = (bytes[6] & 0x0f) | 0x80; bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString('hex');
    return { id: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`, name: basename(path) || path, path };
  }
  routeRevision(s: Session) {
    if (s.provider === 'ollama') {
      const account = s.connectionId ? this.core.chatConnections.list().find(c => c.id === s.connectionId && c.kind === 'ollama') : undefined;
      if ((account?.ollama?.host || s.ollama?.host) !== 'https://ollama.com') return '';
      if (!s.connectionId) return 'ollama-cloud:' + digest(this.core.credentials.credentialRevision('provider:ollama_cloud'));
    } else if (!isApiProvider(s.provider)) return '';
    if (s.connectionId) {
      const account = this.core.chatConnections.list().find(row => row.id === s.connectionId && row.kind === s.provider);
      return account ? 'connection:' + account.id + ':' + digest([account.revision, this.core.credentials.credentialRevision('connection:' + account.id)]) : 'missing:' + s.connectionId;
    }
    return s.provider === 'compatible' ? this.compatibleRoute(s).revision : digest(this.core.credentials.credentialRevision('provider:' + s.provider));
  }
  apiAccess(device: Device, id: string, session?: Session): { remoteExecution: boolean; remoteUnavailableReason?: string } {
    if (this.ownerDevice(device)) return this.ownerApiAccess(id, session);
    const options = session?.api?.options;
    if (options?.collectionSearch || Array.isArray(options?.vectorStoreIds) && options.vectorStoreIds.length) return { remoteExecution: false, remoteUnavailableReason: 'Hosted collection search requires full desktop access.' };
    if (options?.providerCode && !device.caps.includes('providers.execute')) return { remoteExecution: false, remoteUnavailableReason: 'This conversation enables provider-hosted code execution. Grant provider execution or turn this option off.' };
    if (!device.caps.includes('web') && (options?.webSearch || options?.xSearch || options?.fetchPages)) return { remoteExecution: false, remoteUnavailableReason: 'This conversation uses provider-hosted search. Grant web access or turn off hosted search in the conversation.' };
    if (!device.caps.includes('providers.api')) return { remoteExecution: false, remoteUnavailableReason: 'Hosted API use is not granted to this phone. It may be billed; grant it in the desktop’s PMC Mobile settings.' };
    if (session?.connectionId) {
      const granted = device.apiRouteGrants?.['connection:' + session.connectionId];
      const ownerAccess = this.ownerApiAccess(id, session);
      if (!ownerAccess.remoteExecution) return ownerAccess;
      if (!granted || granted !== this.routeRevision(session)) {
        const account = this.core.chatConnections.get(session.connectionId);
        return { remoteExecution: false, remoteUnavailableReason: 'This conversation uses the connection “' + account.name + '”, which this phone is not granted. Review this account on the desktop.' };
      }
      return ownerAccess;
    }
    const pin = device.apiRouteGrants?.['provider:' + id];
    if (pin && pin !== digest([id === 'compatible' ? this.core.settings.compatible.baseUrl : '', this.core.credentials.credentialRevision('provider:' + id)]))
      return { remoteExecution: false, remoteUnavailableReason: 'The account or endpoint changed. Grant the updated route on the desktop.' };
    if (!(device.apiProviders || []).includes(id)) return { remoteExecution: false, remoteUnavailableReason: 'This API provider is not granted to this phone. Update its access on the desktop.' };
    if (id === 'compatible') {
      const route = this.compatibleRoute(session);
      if (route.missing) return { remoteExecution: false, remoteUnavailableReason: 'This conversation’s compatible connection no longer exists on the desktop. Move it to another connection there.' };
      const origin = route.endpoint?.baseUrl ? endpointOrigin(route.endpoint.baseUrl) : '';
      const named = session?.provider === 'compatible' && !!session.connectionId;
      if (!origin || origin !== device.compatibleEndpoint) return { remoteExecution: false, remoteUnavailableReason: named
        ? `This conversation uses the connection “${route.name.slice(0, 60)}”, which this phone is not granted. Continue it on the desktop, or grant that connection to this phone in the desktop’s PMC Mobile settings.`
        : 'The desktop’s compatible endpoint changed after it was granted. Grant the new endpoint on the desktop.' };
      if (route.endpoint!.requiresKey && !this.core.endpointAccess(route.endpoint!, session?.connectionId).key()) return { remoteExecution: false, remoteUnavailableReason: named ? `The connection “${route.name.slice(0, 60)}” has no key on the desktop.` : 'The compatible endpoint has no key on the desktop.' };
    } else if (!this.core.credentials.key(id as any)) return { remoteExecution: false, remoteUnavailableReason: 'This API provider has no key on the desktop. Add it in Settings → Connections.' };
    return { remoteExecution: true };
  }
  ownerApiAccess(id: string, session?: Session): { remoteExecution: boolean; remoteUnavailableReason?: string } {
    if (session?.connectionId && isApiProvider(id) && id !== 'compatible') {
      try { return this.core.accountAccess(id, session.connectionId).key() ? { remoteExecution: true } : { remoteExecution: false, remoteUnavailableReason: 'Add a key to this account in Connections.' }; }
      catch { return { remoteExecution: false, remoteUnavailableReason: 'This provider account is unavailable.' }; }
    }
    if (id === 'compatible') {
      const route = this.compatibleRoute(session);
      if (route.missing) return { remoteExecution: false, remoteUnavailableReason: 'This conversation’s compatible connection no longer exists on the desktop. Move it to another connection.' };
      if (!route.endpoint?.baseUrl) return { remoteExecution: false, remoteUnavailableReason: 'Set up a compatible endpoint in Settings → Connections first.' };
      if (route.endpoint.requiresKey && !this.core.endpointAccess(route.endpoint!, session?.connectionId).key()) return { remoteExecution: false, remoteUnavailableReason: `The connection “${(route.name || 'compatible endpoint').slice(0, 60)}” has no key on the desktop. Add it in Settings → Connections.` };
      return { remoteExecution: true };
    }
    if (!this.core.credentials.key(id as any)) return { remoteExecution: false, remoteUnavailableReason: 'This API provider has no key on the desktop. Add it in Settings → Connections.' };
    return { remoteExecution: true };
  }
  private ollamaAccountAllowed(device: Device, s: Session) {
    if (this.owner(device)) return true;
    const account = s.connectionId ? this.core.chatConnections.list().find(c => c.id === s.connectionId && c.kind === 'ollama') : undefined;
    const host = account?.ollama?.host || s.ollama?.host || this.core.settings.ollama.host;
    if (host === 'https://ollama.com') return !!s.connectionId && device.caps.includes('providers.api') && device.apiRouteGrants?.['connection:' + s.connectionId] === this.routeRevision(s);
    return this.ollamaAllowed(device, host);
  }
  assertRoute(device: Device, sessionId: string, revision: string) {
    const s = this.core.store.session(sessionId);
    if (s.provider === 'ollama' && !this.ollamaAccountAllowed(device, s)) throw remoteError('AUTH_REVOKED', 'This Ollama account is not granted to this device.');
    if (this.routeRevision(s) !== revision) throw remoteError('REVISION_CONFLICT', 'This conversation’s connection changed on the desktop. Review it and try again.');
    if (isApiProvider(s.provider)) { const access = this.apiAccess(device, s.provider, s); if (!access.remoteExecution) throw remoteError('AUTH_REVOKED', access.remoteUnavailableReason!); }
  }
  apiModel(provider: string, model: unknown) {
    if (!isApiProvider(provider)) return;
    const value = typeof model === 'string' ? model.trim() : '';
    if (!value) throw remoteError('INVALID_ARGUMENT', 'Choose an API model or enter its model ID.');
    if (value.length > 512 || /[\u0000-\u001f\u007f]/.test(value)) throw remoteError('INVALID_ARGUMENT', 'A model ID has at most 512 characters and no control characters.');
  }
  providerAccess(device: Device, id: string, p: any) {
    if (isApiProvider(id)) return this.apiAccess(device, id);
    if (this.owner(device)) {
      if (!['ollama', 'codex', 'claude', 'antigravity'].includes(id)) return { remoteExecution: false, remoteUnavailableReason: 'This provider is not supported by PAL for MC.' };
      return p.available === true ? { remoteExecution: true } : { remoteExecution: true, remoteUnavailableReason: id === 'ollama' ? 'Ollama is unavailable on the desktop. Refresh models after checking the configured server.' : 'This provider is unavailable on the desktop.' };
    }
    if (!['ollama', 'codex', 'claude'].includes(id)) return { remoteExecution: false, remoteUnavailableReason: providerTraits[id as ProviderId]?.remoteNote || 'This provider is currently available on the desktop only.' };
    if (id === 'ollama' && !this.ollamaAllowed(device, this.core.settings.ollama.host)) return { remoteExecution: false, remoteUnavailableReason: 'This device is not granted the desktop Ollama server. Update device access on the desktop.' };
    if (id !== 'ollama' && !device.caps.includes('providers.execute')) return { remoteExecution: false, remoteUnavailableReason: 'Native provider execution is not granted to this device.' };
    if (id === 'claude' && p.available !== true) return { remoteExecution: false, remoteUnavailableReason: 'Claude Code is not available on the desktop.' };
    if (id === 'claude' && p.remoteRestricted !== true) return { remoteExecution: false, remoteUnavailableReason: 'Update Claude Code to a version with restricted mode before using it remotely.' };
    const remoteExecution = ['ollama', 'codex', 'claude'].includes(id);
    return p.available === true ? { remoteExecution } : { remoteExecution, remoteUnavailableReason: id === 'ollama' ? 'Ollama is unavailable on the desktop. Refresh models after checking the configured server.' : 'Provider is unavailable on the desktop.' };
  }
  project(device: Device, id: string): Project { this.current(device); const p = this.projects(device).find(p => p.id === id); if (!p) throw remoteError('SCOPE_DENIED', 'Project is not granted to this device.'); return p; }
  inScope(device: Device, s: Session) { return !s.temporary && (this.ownerDevice(device) || device.projects.some(p => p.path === s.cwd) && (s.provider !== 'ollama' || this.ollamaAccountAllowed(device, s))); }
  draftAttachments(s: Session) { return (s.draftAttachments || []).map(a => ({ id: a.id, name: a.name.slice(0, 120), kind: a.kind, mime: a.mime, size: a.size, sha256: a.sha256 })); }
  session(device: Device, id: string) {
    this.require(device, 'chat.read');
    const s = this.core.store.findSession(id);
    if (!s || !this.inScope(device, s)) throw remoteError('SCOPE_DENIED', 'Session is not available to this device.');
    return s;
  }
  execution(device: Device, project?: Project): RemoteExecution { const role = this.role(device); return { deviceId: device.id, projectId: project?.id || '', scopeVersion: device.scopeVersion, ...(device.lifetime === 'until-revoked' ? { lifetime: 'until-revoked' as const } : { expiresAt: device.expiresAt }), role, ...(role === 'owner' ? { profile: workingProfile(device.profile), profileRevision: device.profileRevision || '0' } : {}), caps: [...device.caps], categories: [...device.categories], scriptIds: [...device.scriptIds], memoryHosts: [...device.ollamaHosts || []], apiProviders: [...device.apiProviders || []], apiConnections: [...device.apiConnections || []] }; }
  executes(device: Device, provider: string, session?: Session) {
    if (isApiProvider(provider)) return this.apiAccess(device, provider, session).remoteExecution;
    if (this.owner(device)) return ['ollama', 'codex', 'claude', 'antigravity'].includes(provider);
    if (provider === 'claude') return this.core.capabilities.claude?.remoteRestricted === true && device.caps.includes('providers.execute');
    return provider === 'ollama' && (!session || this.ollamaAccountAllowed(device, session)) || (provider === 'codex' && device.caps.includes('providers.execute'));
  }
  toolsAvailability(s: Session): { toolsAvailable?: boolean | null; toolsUnavailableReason?: string } {
    if (s.provider === 'ollama') return { toolsAvailable: null };
    if (!isApiProvider(s.provider)) return {};
    if (s.provider !== 'compatible') return this.core.toolCalling(s) ? { toolsAvailable: true } : { toolsAvailable: false, toolsUnavailableReason: 'Tool support has not been established for this model.' };
    const route = this.compatibleRoute(s);
    if (route.missing) return { toolsAvailable: false, toolsUnavailableReason: 'This conversation’s connection no longer exists on the desktop.' };
    return route.endpoint?.tools === true ? { toolsAvailable: true } : { toolsAvailable: false, toolsUnavailableReason: 'This endpoint is not declared to support tools. Turn on tool calling for it in the desktop’s Settings → Connections if it does.' };
  }
  workbenchSelected(s: Session): WorkbenchFamily[] { return workbenchFamilies.filter(family => s.capabilities?.[family] === true && (family !== 'host')); }
  workbenchAll(s: Session): WorkbenchFamily[] { return workbenchFamilies.filter(family => s.capabilities?.[family] === true); }
  workbenchDto(device: Device, s: Session) {
    const families = this.workbenchSelected(s); if (!families.length) return { workbenchFamilies: [] as string[], workbenchTakeover: null };
    if (this.owner(device)) return { workbenchFamilies: families, workbenchTakeover: null };
    const names = families.map(family => ({ files: 'Files', images: 'Images', analysis: 'Analysis', host: 'Host commands' })[family]), list = names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names.at(-1) : names[0];
    const owned = s.remote?.deviceId === device.id;
    return { workbenchFamilies: families, workbenchTakeover: owned ? null : 'acknowledge',
      workbenchNote: owned ? `${list} are paused while this phone controls the conversation. Detach it on the desktop to use them again.`
        : `This conversation uses ${list} on the desktop. They pause while your phone controls it; the desktop keeps them selected and they return when it takes the conversation back.` };
  }
  sessionDto(device: Device, s: Session, includeDraft = true) {
    const p = this.projectFor(device, s.cwd);
    const restrictedProvider = this.executes(device, s.provider, s), owner = this.owner(device);
    const folder = s.folderId ? this.core.store.folders().find(folder => folder.id === s.folderId) : undefined, draftAttachmentCount = s.draftAttachments?.length || 0;
    const minecraft = this.core.minecraft.isMinecraftSessionSync(s.cwd);
    return { id: s.id, provider: s.provider, title: s.title.slice(0, 100), projectId: p.id, project: p.path, mode: s.mode, status: s.status, model: s.model, effort: s.effort || '', draft: includeDraft ? s.draft : '', draftIncluded: includeDraft, draftRevision: s.draftRevision || '0', configRevision: s.configRevision || '0', revision: s.revision || '0', turnId: s.turnId, remoteRestricted: owner ? limitedControlled(s) : !!s.remote,
      canSend: restrictedProvider && device.caps.includes('chat.write') && s.mode === 'managed' && (owner || !s.remote || s.remote.deviceId === device.id),
      controller: this.controllerDto(device, s),
      queuedCount: s.queuedCount || 0, pendingUpdates: this.core.pings.waiting(s.id), canQueue: s.provider === 'ollama' && !!s.remote, canConfigure: this.canConfigure(device, s), pinned: !!s.pinned, archived: !!s.archived, unread: !!s.unread, readAt: s.readAt ?? 0, folderId: s.folderId ?? null, folderName: folder?.name ?? null, draftAttachmentCount, draftAttachmentHint: draftAttachmentCount ? `${draftAttachmentCount} desktop draft attachment${draftAttachmentCount === 1 ? ' is' : 's are'} waiting. Review ${draftAttachmentCount === 1 ? 'it' : 'them'} before editing or sending.` : null,
      draftAttachments: includeDraft ? this.draftAttachments(s) : [],
      updated: s.updated, activity: s.activity, agents: this.agentsDto(s), parentId: s.parentId, timeZone: s.timeZone ?? null,
      quotaWait: quotaView(s.quotaWait) ?? null,
      tools: (s.provider === 'ollama' ? s.ollama?.tools : isApiProvider(s.provider) ? s.api?.tools : false) === true, ...this.toolsAvailability(s),
      ...(minecraft ? { minecraft: true } : {}),
      ...(isApiProvider(s.provider) ? { routeRevision: this.routeRevision(s), providerOptions: s.api?.options, imagesAvailable: this.core.apiModelGate(s.provider, s.model || '', s.connectionId, 'images') } : {}),
      ...(s.connectionId ? { connectionId: s.connectionId, connectionName: this.core.chatConnections.list().find(c => c.id === s.connectionId)?.name } : {}),
      ...this.workbenchDto(device, s),
      ...(owner ? { capabilities: this.workbenchAll(s), effectivePolicy: s.effectivePolicy || null, task: s.task ? { id: s.task.id, text: s.task.text } : null } : {}),
      ollamaHost: s.provider === 'ollama' ? s.ollama?.host : undefined, error: s.error ? 'The desktop provider reported an error. Review Activity.' : undefined };
  }
  async ownerCreate(device: Device, p: any, onSave?: (s: Session) => void) {
    let cwd: string;
    if (p.cwd !== undefined) {
      try { cwd = await realpath(p.cwd); } catch { throw remoteError('INVALID_ARGUMENT', 'That folder does not exist on the desktop.'); }
    } else cwd = this.project(device, p.projectId).path;
    const project = this.projectFor(device, cwd), execution = this.execution(device, project);
    const check = () => { this.current(device); if (!this.owner(device)) throw remoteError('AUTH_REVOKED', 'Owner access changed.'); }; check();
    const { projectId: _project, cwd: _cwd, handoffDraft, capabilities, connectionId, ...rest } = p;
    return this.core.create({ ...rest, cwd, trusted: true, ...(capabilities ? { capabilities } : {}), ...(connectionId !== undefined ? { connectionId } : {}) }, check, { remote: execution, effectivePolicy: 'desktop', draft: handoffDraft, onSave });
  }
  controllerDto(device: Device, s: Session) {
    if (!s.remote) return { kind: 'desktop', role: 'desktop', self: false };
    return { kind: 'device', role: deviceRole(s.remote.role), self: s.remote.deviceId === device.id };
  }
  agentRef(sessionId: string, nativeId: string) { return createHmac('sha256', this.core.store.get('remoteCursorKey', '')).update('agent\0' + sessionId + '\0' + nativeId).digest('base64url').slice(0, 22); }
  agentId(sessionId: string, id: string) { try { this.core.store.session(id); return id; } catch { return this.agentRef(sessionId, id); } }
  agentsDto(s: Session) {
    return (s.agents || []).slice(-32).map(a => ({ id: this.agentId(s.id, a.id), name: String(a.name || '').slice(0, 200), ...(a.task ? { task: a.task.slice(0, 1000) } : {}), status: a.status, ...(a.detail ? { detail: a.detail.slice(0, 2000) } : {}), ...(a.parentId ? { parentId: this.agentId(s.id, a.parentId) } : {}), updated: a.updated }));
  }
  canConfigure(device: Device, s: Session) {
    const supported = s.provider === 'ollama' ? this.ollamaAllowed(device, s.ollama?.host || '') : providerTraits[s.provider as ProviderId]?.configure === true && this.executes(device, s.provider, s);
    const activeAgents = s.agents?.some(agent => ['starting', 'running', 'waiting'].includes(agent.status));
    const awaitingApproval = [...this.core.approvals.values()].some(approval => approval.value.sessionId === s.id);
    return supported && device.caps.includes('chat.write') && (s.provider === 'ollama' || !this.core.settings.paused) && s.mode === 'managed' && !busy(s) && !activeAgents && !awaitingApproval && (this.owner(device) ? ownerControlled(s) || s.remote?.deviceId === device.id : s.remote?.deviceId === device.id);
  }
  approval(device: Device, id: string) {
    this.require(device, 'approvals.answer'); const a = this.core.approvals.get(id)?.value;
    if (!a) throw remoteError('APPROVAL_GONE', 'This request has already ended.');
    const session = this.session(device, a.sessionId); return { a, session };
  }
  approvalDto(device: Device, a: Approval) {
    const session = this.session(device, a.sessionId);
    const provider = ['provider', 'permissions', 'cli'].includes(a.kind);
    const canAnswer = (this.owner(device) ? ownerControlled(session) : !!session.remote && session.remote.deviceId === device.id && session.effectivePolicy === 'restricted') && a.remoteAllow !== false && (a.kind !== 'image' || session.provider === 'ollama' && device.caps.includes('capture.preview')) && (!provider || device.caps.includes('approvals.provider'));
    const parentSessionIds: string[] = []; let owner = session;
    while (owner.parentId && !parentSessionIds.includes(owner.parentId)) {
      const parent = this.core.store.findSession(owner.parentId);
      if (!parent || !this.inScope(device, parent)) break;
      parentSessionIds.push(parent.id); owner = parent;
    }
    const base = { id: a.id, sessionId: a.sessionId, parentSessionIds, kind: a.kind, title: a.title, detail: a.detail, ...(a.url ? { url: a.url } : {}), ...(a.nativeThreadId ? { agentId: this.agentId(a.sessionId, a.nativeThreadId) } : {}), choices: a.choices, questions: a.questions || [], fields: a.fields || {}, time: a.time, revision: '1', turnId: session.turnId || '' };
    const large = Buffer.byteLength(JSON.stringify(base)) > 64000;
    return { ...base, ...(large ? { title: a.title.slice(0, 200), detail: 'This proposal is too large for mobile review. Review it on the desktop.', questions: [], fields: {} } : {}), digest: digest(base), canAnswer: canAnswer && !large && reviewComplete(a) };
  }
  cursor(device: Device) {
    const payload = Buffer.from(JSON.stringify({ device: device.id, scope: device.scopeVersion, epoch: this.registry.epoch, seq: this.registry.highWater(device.id) })).toString('base64url');
    return createHmac('sha256', this.core.store.get('remoteCursorKey', '')).update(payload).digest('base64url');
  }
  permissions(device: Device) {
    const owner = this.owner(device), s = ordinarySettings(this.core.settings, this.execution(device, this.projects(device)[0]));
    const access = effectiveAccess(this.core.settings, { ...device, role: this.role(device) });
    return { profile: s.profile, paused: s.paused, categories: s.categories, caps: device.caps, revision: this.core.store.get('settingsRevision', '0'), restricted: !owner,
      grants: owner ? s.grants : s.grants.filter(g => device.projects.some(p => p.path === g.cwd)),
      role: this.role(device), storedRole: deviceRole(device.role), access, workingProfile: access.profileId, profileRevision: device.profileRevision || '0',
      bypassCliPermissions: owner ? s.bypassCliPermissions : false, bypassComputerPermissions: owner ? s.bypassComputerPermissions : false };
  }
  settings(device: Device) {
    this.current(device); const ollamaAllowed = this.ollamaAllowed(device, this.core.settings.ollama.host);
    return { assistantName: this.core.settings.assistantName, personality: this.core.settings.personality, revision: this.core.store.get('settingsRevision', '0'), showMemoryCitations: this.core.settings.showMemoryCitations === true, minecraft: { enabled: this.core.minecraft.isEnabled() }, time: { enabled: this.core.settings.time.enabled, conversationTiming: this.core.settings.time.conversationTiming, zoneMode: this.core.settings.time.zoneMode, fixedZone: this.core.settings.time.fixedZone, clockFormat: this.core.settings.time.clockFormat }, webSearch: { enabled: this.core.settings.webSearch.enabled && device.caps.includes('web'), provider: this.core.settings.webSearch.provider }, defaultModel: ollamaAllowed ? this.core.settings.ollama.model : '', ollamaHost: ollamaAllowed ? ollamaHost(this.core.settings.ollama.host) : '' };
  }
  messages(device: Device, id: string, before?: string, limit = 100) { this.session(device, id); return mobilePage(this.core.store, id, before, limit); }

  /** Resolves a scoped project root for read-only Minecraft workspace inspection. */
  private resolveMinecraftRoot(device: Device, p: { sessionId?: string; projectId?: string; path?: string }): string {
    this.require(device, 'chat.read');
    if (p.sessionId) return this.session(device, p.sessionId).cwd;
    if (p.projectId) return this.project(device, p.projectId).path;
    if (p.path) {
      if (this.owner(device)) return p.path;
      let real = ''; try { real = realpathSync(p.path); } catch { /* A missing folder and a forbidden one get the same answer. */ }
      if (real && device.projects.some(pr => pr.path === real)) return real;
      throw remoteError('SCOPE_DENIED', 'This folder is outside the projects granted to this phone.');
    }
    throw remoteError('INVALID_ARGUMENT', 'Choose a session or project folder to inspect.');
  }
  /** Verifies a LinkGrant belongs to a project granted to this phone before reading through it. */
  private authorizeLink(device: Device, linkId: string, expectedSource?: string) {
    const grant = this.core.minecraft.links.get(linkId);
    if (!grant) throw remoteError('INVALID_ARGUMENT', 'Linked Minecraft target no longer exists.');
    let source = expectedSource; try { if (source) source = realpathSync(source); } catch { /* Then it is compared as given. */ }
    if (source && grant.sourceCwd !== source)
      throw remoteError('SCOPE_DENIED', 'That link belongs to a different project.');
    if (!this.owner(device) && !device.projects.some(pr => pr.path === grant.sourceCwd))
      throw remoteError('SCOPE_DENIED', 'That linked pack is outside this phone’s granted projects.');
    return grant;
  }

  /**
   * What this phone may read for one Minecraft request. A phone's right to a project is separate from where a model
   * may process it, so a link's sharing policy neither widens nor narrows this decision.
   */
  private async minecraftTarget(device: Device, root: string | undefined, request: TargetRequest) {
    this.current(device);
    if (request.linkId) this.authorizeLink(device, request.linkId, root);
    if (request.path && !this.owner(device)) {
      const real = await realpath(request.path).catch(() => ''), project = root ? await realpath(root).catch(() => root) : '';
      const linked = !!real && device.projects.some(row => row.path === project) && this.core.minecraft.links.reaches(project, real);
      if (!real || !linked && !device.projects.some(row => isInside(row.path, real))) throw remoteError('SCOPE_DENIED', 'That folder is outside the projects granted to this phone.');
    }
    return await localTarget(this.core, request, root);
  }
  /** A link as this phone needs it. A limited phone learns the target's name, not where it is on this computer. */
  private linkView(device: Device, link: LinkGrant) {
    return this.owner(device) ? link : { ...link, targetPath: basename(link.targetPath), dev: '0', ino: '0' };
  }
  /** Runs one inspection that ends when this phone's access does. */
  private async minecraftJob<T>(device: Device, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController(), id = randomUUID();
    this.actions.set(id, { deviceId: device.id, controller, check: () => { this.current(device); controller.signal.throwIfAborted(); } });
    try { const result = await work(controller.signal); this.current(device); return result; } finally { this.actions.delete(id); }
  }
  /** A report that always fits one frame: what is left out is named and read page by page. */
  private minecraftView(device: Device, operation: string, result: Record<string, any>) {
    const { reportId, checkedAt, ...payload } = result, view = { operation, ...(checkedAt === undefined ? {} : { checkedAt }), ...projectReport({ id: String(reportId || ''), payload, summary: '' }, 384 * 1024) };
    return this.owner(device) ? view : withoutLocations(view, this.reportFolders(reportId));
  }
  /** The folders a report read, longest first, so each is named and never located. */
  private reportFolders(reportId: unknown) { return (this.core.minecraft.reports.get(reportId)?.targets || []).map(target => target.path).filter(path => path !== '/').sort((a, b) => b.length - a.length); }

  snapshot(device: Device, selected?: string) {
    this.require(device, 'chat.read');
    const sessions = this.core.store.sessions().filter(s => this.inScope(device, s));
    const ids = new Set(sessions.map(s => s.id));
    const initial = sessions.slice(0, 50), selectedSession = sessions.find(s => s.id === selected);
    if (selectedSession && !initial.some(s => s.id === selected)) initial.push(selectedSession);
    const messagePage = selectedSession ? this.messages(device, selectedSession.id) : { items: [], before: null };
    const accounts = this.core.chatConnections.list().filter(c => this.owner(device) || device.apiRouteGrants?.['connection:' + c.id] === this.routeRevision({ provider: c.kind, connectionId: c.id } as Session));
    const snapshot = { cursor: this.cursor(device), cacheEpoch: this.core.store.get('transcriptEpoch', this.registry.epoch), sessionIds: sessions.map(s => s.id), nextSessionOffset: sessions.length > 50 ? 50 : null, sessions: initial.map(s => this.sessionDto(device, s, s.id === selected)), projects: this.projects(device),
      approvals: device.caps.includes('approvals.answer') ? [...this.core.approvals.values()].filter(a => ids.has(a.value.sessionId)).map(a => this.approvalDto(device, a.value)) : [],
      providers: Object.fromEntries(Object.entries(this.core.capabilities).map(([id, p]: [string, any]) => { const access = this.providerAccess(device, id, p), allowed = id === 'ollama' ? this.ollamaAllowed(device, this.core.settings.ollama.host) : isApiProvider(id) ? access.remoteExecution : device.caps.includes('providers.execute'); const connections = accounts.filter(c => c.kind === id).map(c => ({ id: c.id, name: c.name, variant: c.variant, revision: c.revision, processing: c.task?.processing })); return [id, { available: p.available === true || connections.length > 0, connections, models: allowed ? compactModels(p.models || [], Infinity).items : [], modelsStatus: allowed ? p.modelsStatus || 'unknown' : 'unavailable', ...(allowed && p.modelsUnlisted === true ? { modelsUnlisted: true } : {}), ...access, defaultRemoteExecution: access.remoteExecution, ...(connections.length ? { remoteExecution: true } : {}), traits: this.mobileTraits(id) }]; })),
      permissions: this.permissions(device), settings: this.settings(device), messages: messagePage.items, messagesBefore: messagePage.before };
    const tooLarge = () => Buffer.byteLength(JSON.stringify(snapshot)) > 1024 * 1024 - 4096;
    const catalogs = Object.values(snapshot.providers).filter(p => p.models.length).map(p => ({ p, bytes: Buffer.byteLength(JSON.stringify(p.models)) })).sort((a, b) => b.bytes - a.bytes);
    for (let total = catalogs.reduce((sum, row) => sum + row.bytes, 0); catalogs.length && total > 400_000;) { const row = catalogs.shift()!; total -= row.bytes; row.p.models = []; row.p.modelsStatus = 'unknown'; }
    while (tooLarge() && snapshot.messages.length) { snapshot.messages.shift(); snapshot.messagesBefore = snapshot.messages[0]?.id ?? null; }
    while (tooLarge() && snapshot.sessions.length > 1) { const index = snapshot.sessions.findLastIndex(s => s.id !== selected); if (index < 0) break; snapshot.sessions.splice(index, 1); snapshot.nextSessionOffset = Math.min(snapshot.nextSessionOffset ?? 50, index); }
    if (tooLarge()) snapshot.approvals = snapshot.approvals.map(a => ({ ...a, detail: 'Review this pending request on the desktop.', questions: [], fields: {}, canAnswer: false }));
    if (tooLarge()) throw remoteError('LIMIT_EXCEEDED', 'The desktop snapshot exceeds this protocol version’s limit.');
    return snapshot;
  }
  mobileTraits(id: string) {
    const t = providerTraits[id as ProviderId]; if (!t) return undefined;
    const images = id === 'compatible' ? (this.core.settings.compatible?.images === true ? 'yes' : 'no') : t.images;
    const toolCalling = t.tools === 'native' ? 'native' : id === 'ollama' ? 'per-model' : id === 'compatible' ? (this.core.settings.compatible?.tools === true ? 'yes' : 'no') : 'yes';
    return { ...t, label: id === 'compatible' ? (this.core.settings.compatible?.label || t.label) : t.label, kind: t.kind, modelRequired: t.modelRequired, customModel: t.customModel, effort: t.effort, images, tools: t.tools, toolCalling, webSearch: t.webSearch, queue: t.queue, configure: t.configure, billed: t.billed, remoteNote: t.remoteNote };
  }
  memorySession(device: Device, sessionId: string) {
    const session = this.session(device, sessionId);
    if (!this.ollamaAllowed(device, this.core.memory.host(session))) throw remoteError('SCOPE_DENIED', 'This phone is not granted the memory server this conversation uses. Update its access on the desktop.');
    return session;
  }
  category(device: Device, projectId: string, category: string) {
    this.require(device, 'desktop.control'); const project = this.project(device, projectId), settings = ordinarySettings(this.core.settings, this.execution(device, project));
    if (settings.paused) throw remoteError('POLICY_PAUSED', 'Desktop actions are paused.');
    if (!categoryEnabled(settings, category)) throw remoteError('CATEGORY_DISABLED', 'This desktop category is disabled.');
    return { project, settings };
  }
  async dispatch(device: Device, method: string, p: any, commandId?: string): Promise<any> {
    try { return await this.core.withMutation(() => this.dispatchInner(device, method, p, commandId)); }
    catch (error: any) {
      if (this.owner(device) && error?.remote !== true && typeof error?.message === 'string' && error.message.trim())
        throw remoteError(typeof error.code === 'string' && /^[A-Z_]+$/.test(error.code) ? error.code : 'INVALID_ARGUMENT', error.message.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 400));
      throw error;
    }
  }
  private async dispatchInner(device: Device, method: string, p: any, commandId?: string): Promise<any> {
    this.current(device);
    switch (method) {
      case 'sync.open': return this.snapshot(device, p.selectedSessionId);
      case 'sync.ack': return true;
      case 'projects.list': this.require(device, 'chat.read'); return this.projects(device);
      case 'sessions.list': {
        this.require(device, 'chat.read'); const sessions = this.core.store.sessions().filter(s => this.inScope(device, s) && (!p.filter || `${s.title} ${s.provider} ${s.cwd}`.toLowerCase().includes(p.filter.toLowerCase())));
        return { items: sessions.slice(p.offset, p.offset + 50).map(s => this.sessionDto(device, s, false)), nextOffset: sessions.length > p.offset + 50 ? p.offset + 50 : null, total: sessions.length, ...(p.withIds ? { ids: sessions.slice(0, 5000).map(s => s.id), idsTruncated: sessions.length > 5000 } : {}) };
      }
      case 'sessions.batch': {
        this.require(device, 'chat.read'); const wanted = new Set<string>(p.sessionIds), found = this.core.store.sessions().filter(s => wanted.has(s.id) && this.inScope(device, s));
        const present = new Set(found.map(s => s.id));
        return { items: found.map(s => this.sessionDto(device, s, false)), missing: p.sessionIds.filter((id: string) => !present.has(id)) };
      }
      case 'sessions.get': return this.sessionDto(device, this.session(device, p.sessionId));
      case 'sessions.messages': return this.messages(device, p.sessionId, p.before, p.limit);
      case 'sessions.messagePart': this.session(device, p.sessionId); return mobilePart(this.core.store, p);
      case 'sessions.create': {
        this.require(device, 'chat.write');
        if (this.owner(device)) return this.sessionDto(device, await this.ownerCreate(device, p));
        if (p.cwd !== undefined || p.capabilities !== undefined || p.connectionId !== undefined && ((!isApiProvider(p.provider) && p.provider !== 'ollama') || !device.apiConnections?.includes(p.connectionId)) || p.provider === 'antigravity') throw remoteError('SCOPE_DENIED', 'This phone has limited access. Choose a granted project and provider.');
        const project = this.project(device, p.projectId);
        if (isApiProvider(p.provider)) { const access = this.apiAccess(device, p.provider, p.connectionId ? { provider: p.provider, connectionId: p.connectionId } as Session : undefined); if (!access.remoteExecution) throw remoteError('SCOPE_DENIED', access.remoteUnavailableReason!); this.apiModel(p.provider, p.model); }
        else if (p.provider !== 'ollama') this.require(device, 'providers.execute');
        if (p.provider === 'compatible' && p.tools === true && !this.core.apiModelGate('compatible', p.model, p.connectionId, 'local-tools')) throw remoteError('INVALID_ARGUMENT', 'This endpoint is not declared to support tools. Turn on tool calling for it in the desktop’s Settings → Connections if it does.');
        if (p.provider === 'claude' && this.core.capabilities.claude?.remoteRestricted !== true) throw remoteError('PROVIDER_POLICY_UNSAFE', 'This Claude Code version cannot enforce PAL restricted mode. Update Claude Code on the desktop.');
        const host = p.provider === 'ollama' ? ollamaHost(p.connectionId ? this.core.chatConnections.get(p.connectionId, 'ollama').ollama!.host : this.core.settings.ollama.host) : '';
        const check = () => { this.current(device); if (p.provider === 'ollama' && (!this.ollamaAccountAllowed(device, { provider: 'ollama', connectionId: p.connectionId, ollama: { host } } as Session) || (!p.connectionId && ollamaHost(this.core.settings.ollama.host) !== host))) throw remoteError('SCOPE_DENIED', 'The desktop Ollama server changed. Update device scopes locally.'); }; check();
        const session = await this.core.create({ ...p, cwd: project.path, trusted: true, ...(host ? { ollamaHost: host } : {}) }, () => { check(); if (isApiProvider(p.provider) && !this.apiAccess(device, p.provider, p.connectionId ? { provider: p.provider, connectionId: p.connectionId } as Session : undefined).remoteExecution) throw remoteError('AUTH_REVOKED', 'Hosted API access changed.'); }, { remote: this.execution(device, project), effectivePolicy: p.provider === 'ollama' || p.provider === 'claude' || isApiProvider(p.provider) ? 'restricted' : 'unknown', ...(p.handoffDraft !== undefined ? { draft: p.handoffDraft } : {}) });
        return this.sessionDto(device, session);
      }
      case 'sessions.send': {
        this.require(device, 'chat.write'); const session = this.session(device, p.sessionId);
        if (isApiProvider(session.provider)) { const access = this.apiAccess(device, session.provider, session); if (!access.remoteExecution) throw remoteError('SCOPE_DENIED', access.remoteUnavailableReason!); }
        if (!this.sessionDto(device, session).canSend) throw remoteError('PROVIDER_POLICY_UNSAFE', 'Stop and attach a supported restricted session before sending.');
        const route = this.routeRevision(session);
        if (p.expectedRouteRevision !== undefined && p.expectedRouteRevision !== route) throw remoteError('REVISION_CONFLICT', 'This conversation’s connection changed on the desktop. Review it and try again.');
        const families = this.owner(device) ? [] : this.workbenchSelected(session), ownedBefore = session.remote?.deviceId === device.id, acknowledged: string[] = p.workbenchAcknowledged || [];
        if (families.length && !ownedBefore) {
          if (p.workbenchAcknowledged === undefined) throw remoteError('PROVIDER_POLICY_UNSAFE', `${this.workbenchDto(device, session).workbenchNote} Update PMC Mobile to continue it here without them, or continue on the desktop.`);
          if (JSON.stringify([...acknowledged].sort()) !== JSON.stringify([...families].sort())) throw remoteError('REVISION_CONFLICT', 'The conversation’s Files, Images or Analysis selection changed on the desktop. Review it again.');
        }
        const unacknowledged = () => { if (!ownedBefore && !this.owner(device) && this.workbenchSelected(this.core.store.session(session.id)).some(family => !acknowledged.includes(family))) throw remoteError('REVISION_CONFLICT', 'The conversation’s Files, Images or Analysis selection changed on the desktop. Review it again.'); };
        if (p.originalFiles?.length && !this.owner(device)) throw remoteError('SCOPE_DENIED', 'Original provider files require owner access.');
        if (p.attachments.length || p.desktopAttachments?.length) this.require(device, 'attachments.write');
        const images = this.media.resolve(device, session.id, p.attachments);
        if (busy(session) && !this.core.sendQueue.shouldQueue(session)) throw remoteError('SESSION_BUSY', 'This session is busy.');
        if (device.caps.includes('web') === false && p.webSearch) throw remoteError('SCOPE_DENIED', 'Web search is not granted.');
        if (!busy(session) && this.core.store.sessions().filter(s => s.remote?.deviceId === device.id && busy(s)).length >= 2) throw remoteError('SESSION_BUSY', 'Two remote turns are already active.');
        const turnId = randomUUID(), project = this.projectFor(device, session.cwd);
        let accepting = false;
        try {
          const { expectedRouteRevision: _route, workbenchAcknowledged: _families, ...send } = p;
          const outcome = await this.core.sendRemote({ ...send, id: session.id, turnId, images, ...(p.desktopAttachments ? { attachmentIds: p.desktopAttachments.map((a: any) => a.id) } : {}) }, this.execution(device, project), () => { this.current(device); this.assertRoute(device, session.id, route); unacknowledged(); }, () => { accepting = true; }, () => { this.media.submitted(device, p.attachments); }, () => { accepting = false; });
          const result = { commandId, status: typeof outcome === 'object' && outcome.queued ? 'queued' : 'accepted', turnId }; this.registry.finish(device.id, commandId!, { status: 'completed', result }); return result;
        } catch (error: any) {
          if (accepting || error?.code === 'OUTCOME_UNKNOWN') throw remoteError('OUTCOME_UNKNOWN', 'The provider may have accepted this turn. Reconcile its status before sending again.');
          this.assertRoute(device, session.id, route);
          throw error;
        }
      }
      case 'time.now': { this.require(device, 'chat.read'); const s = this.session(device, p.sessionId), choice = this.core.temporal.preview(s.id); return { ...this.core.temporal.now(s.id, p.timeZone), ...(p.timeZone === undefined && choice.reason ? { reason: choice.reason } : {}), enabled: this.core.temporal.enabled(), conversationTiming: this.core.temporal.timingEnabled() }; }
      case 'time.elapsed': { this.require(device, 'chat.read'); const s = this.session(device, p.sessionId); return this.core.temporal.elapsed(s.id, p.anchor, p.messageId); }
      case 'sessions.timeZone': {
        this.require(device, 'chat.write'); const s = this.session(device, p.sessionId);
        if (s.remote && s.remote.deviceId !== device.id && !this.owner(device)) throw remoteError('SCOPE_DENIED', 'Another phone controls this conversation.');
        if ((s.configRevision || '0') !== p.expectedConfigRevision) throw remoteError('REVISION_CONFLICT', 'Session configuration changed.');
        let saved: Session; try { saved = this.core.temporal.setZone(s.id, p.timeZone); } catch (error: any) { throw remoteError('INVALID_ARGUMENT', error.message); }
        return this.sessionDto(device, saved);
      }
      case 'sessions.stop': this.session(device, p.sessionId); return this.core.stop(p.sessionId);
      case 'sessions.disconnect': this.require(device, 'chat.write'); this.session(device, p.sessionId); return this.core.disconnect(p.sessionId);
      case 'sessions.rename': {
        this.require(device, 'chat.write'); const s = this.session(device, p.sessionId);
        if ((s.revision || '0') !== p.expectedRevision) throw remoteError('REVISION_CONFLICT', 'Session changed. Review its current title.');
        return this.sessionDto(device, this.core.updateSession(s.id, { title: sessionTitle(p.title) }));
      }
      case 'sessions.organize': {
        this.require(device, 'chat.write'); const s = this.session(device, p.sessionId);
        if ((s.revision || '0') !== p.expectedRevision) throw remoteError('REVISION_CONFLICT', 'Session changed. Review its organization.');
        if ((p.pinned === undefined || p.pinned === !!s.pinned) && (p.archived === undefined || p.archived === !!s.archived)) throw remoteError('INVALID_ARGUMENT', 'Choose a session organization change.');
        const organized = await this.core.rpc('session.organize', { id: s.id, expectedRevision: p.expectedRevision, ...(p.pinned === undefined ? {} : { pinned: p.pinned }), ...(p.archived === undefined ? {} : { archived: p.archived }) });
        return this.sessionDto(device, organized);
      }
      case 'sessions.read': { const s = this.session(device, p.sessionId); if (!s.unread) return this.sessionDto(device, s, false); return this.sessionDto(device, await this.core.rpc('session.read', { id: s.id }), false); }
      case 'drafts.get': { const s = this.session(device, p.sessionId); return { text: s.draft, revision: s.draftRevision || '0' }; }
      case 'drafts.put': {
        this.require(device, 'chat.write'); const current = this.session(device, p.sessionId), desktop = current.draftAttachments || [];
        let kept: string[] | undefined;
        if (p.desktopAttachmentIds !== undefined) {
          if (!p.desktopAttachmentIds.every((id: string) => desktop.some(a => a.id === id))) throw remoteError('REVISION_CONFLICT', 'The desktop draft attachments changed. Review them again.');
          kept = desktop.filter(a => p.desktopAttachmentIds.includes(a.id)).map(a => a.id);
        } else if (desktop.length && p.text !== current.draft) throw remoteError('REVISION_CONFLICT', 'This desktop draft has attachments. Edit it from the desktop or remove those attachments first.');
        const s = this.core.draft(p.sessionId, p.text, p.expectedRevision, undefined, kept); return { text: s.draft, revision: s.draftRevision || '0', draftAttachments: this.draftAttachments(s) };
      }
      case 'drafts.attachmentPreview': return this.media.previewDraft(device, p);
      case 'messages.bookmark': {
        this.require(device, 'chat.write'); const s = this.session(device, p.sessionId);
        await this.core.rpc('message.bookmark', { sessionId: s.id, messageId: p.messageId, bookmarked: p.bookmarked });
        return mobileMessage(this.core.store, s.id, p.messageId);
      }
      case 'sessions.behavior': {
        const s = this.session(device, p.sessionId), resolved = this.core.resolvedBehavior(s.id);
        return { source: resolved.source, profile: resolved.profile ? { label: resolved.profile.label.slice(0, 80) } : null, posture: resolved.posture ? { label: resolved.posture.label.slice(0, 80), pinned: resolved.posture.pinned } : null,
          standingInstructions: !!s.behavior?.instructions, warnings: resolved.warnings.slice(0, 5).map(warning => String(warning).slice(0, 200)) };
      }
      case 'workflows.status': {
        const s = this.session(device, p.sessionId), results = await this.core.workflows.dispatch('results.list', { sessionId: s.id, limit: p.limit }); this.current(device);
        return {
          results: results.map((r: any) => ({ id: r.id, time: r.time, providerOutcome: r.providerOutcome, verification: r.verification, gate: r.gate, editedSinceCheck: r.editedSinceCheck === true, uncertainty: typeof r.uncertainty === 'string' ? r.uncertainty.slice(0, 400) : null,
            checks: (r.checklist || []).slice(0, 20).map((c: any) => ({ label: String(c.label).slice(0, 120), status: c.status, ...(Number.isInteger(c.exitCode) ? { exitCode: c.exitCode } : {}) })) })),
          schedules: [],
        };
      }
      // ── Minecraft Workspace read-only inspection (minecraft.v1) ──────────────────────────────
      case 'mc.status': {
        const status = await this.core.minecraft.status();
        if (this.owner(device)) return status;
        // Totals over every project would say how much this phone cannot see.
        const links = (await this.core.minecraft.links.list(undefined, false)).filter(link => device.projects.some(row => row.path === link.sourceCwd));
        return { enabled: status.enabled, autoDetect: status.autoDetect, workerRunning: status.workerRunning, linkCount: links.length, cachedJars: 0, indexBytes: 0 };
      }
      case 'mc.detect': {
        const path = this.resolveMinecraftRoot(device, p);
        return await this.minecraftJob(device, async signal => this.minecraftView(device, 'mc_inspect_target', await this.core.minecraft.inspect('mc_inspect_target', { path }, { cwd: path, signal, resolve: request => this.minecraftTarget(device, path, request) })));
      }
      case 'mc.links.defaults': this.require(device, 'chat.read'); if (p.sessionId) this.session(device, p.sessionId); return this.core.minecraft.linkDefaults(p.sessionId);
      case 'mc.catalog': this.require(device, 'chat.read'); this.core.minecraft.requireEnabled(); return this.core.minecraft.catalog();
      case 'mc.run': {
        const root = this.resolveMinecraftRoot(device, { sessionId: p.sessionId, projectId: p.projectId });
        return await this.minecraftJob(device, async signal => this.minecraftView(device, p.name, await this.core.minecraft.inspect(p.name, p.args || {}, { cwd: root, signal, requestId: `${device.id}:${p.requestId}`, resolve: request => this.minecraftTarget(device, root, request) })));
      }
      case 'mc.page': {
        const root = this.resolveMinecraftRoot(device, { sessionId: p.sessionId, projectId: p.projectId });
        const page = await this.core.minecraft.page(p.reportId, p.field, p.offset || 0, 256 * 1024, request => this.minecraftTarget(device, root, request)); this.current(device);
        return this.owner(device) ? page : withoutLocations(page, this.reportFolders(p.reportId));
      }
      case 'mc.pin': {
        const root = this.resolveMinecraftRoot(device, { sessionId: p.sessionId, projectId: p.projectId });
        return await this.core.minecraft.pin(p.reportId, p.fingerprint, p.pinned, request => this.minecraftTarget(device, root, request));
      }
      case 'mc.cancel': this.require(device, 'chat.read'); return { cancelled: this.core.minecraft.cancel(`${device.id}:${p.requestId}`) };
      case 'mc.evidence.attach': {
        const session = this.session(device, p.sessionId), report = this.core.minecraft.reports.get(p.reportId);
        if (!report) throw remoteError('INVALID_ARGUMENT', 'That report is no longer kept. Run the check again.');
        await this.core.minecraft.permitted(report, request => this.minecraftTarget(device, session.cwd, request)); this.current(device);
        return await this.core.minecraft.evidence.attach(session.id, report, p.findings);
      }
      case 'mc.links.list': {
        this.require(device, 'chat.read');
        if (p.sessionId || p.projectId || p.sourceCwd) {
          const root = this.resolveMinecraftRoot(device, { sessionId: p.sessionId, projectId: p.projectId, path: p.sourceCwd });
          return (await this.core.minecraft.listLinks(root)).map(link => this.linkView(device, link));
        }
        const all = await this.core.minecraft.listLinks();
        if (this.owner(device)) return all;
        const allowedPaths = new Set(device.projects.map(pr => pr.path));
        return all.filter(link => allowedPaths.has(link.sourceCwd)).map(link => this.linkView(device, link));
      }
      case 'mc.parity': {
        const root = this.resolveMinecraftRoot(device, { sessionId: p.sessionId, projectId: p.projectId, path: p.modRoot });
        return await this.minecraftJob(device, async signal => this.minecraftView(device, 'mc_check_parity', await this.core.minecraft.checkParity({ modRoot: root, linkId: p.linkId, packRoot: p.packRoot, modId: p.modId, testedSha256: p.testedSha256, signal, resolve: request => this.minecraftTarget(device, root, request) })));
      }
      case 'mc.resolveResource': {
        this.require(device, 'chat.read');
        const scoped = p.sessionId || p.projectId ? this.resolveMinecraftRoot(device, { sessionId: p.sessionId, projectId: p.projectId }) : undefined;
        const modRoot = p.modRoot ? this.resolveMinecraftRoot(device, { path: p.modRoot }) : p.linkId ? scoped : undefined;
        const targetRoot = p.targetRoot ? this.resolveMinecraftRoot(device, { path: p.targetRoot }) : p.linkId ? undefined : scoped;
        return await this.minecraftJob(device, async signal => this.minecraftView(device, 'mc_resolve_resource', await this.core.minecraft.resolveResource({ targetRoot, linkId: p.linkId, resourceId: p.resourceId, domain: p.domain, modRoot, signal, resolve: request => this.minecraftTarget(device, scoped || modRoot, request) }) as any));
      }
      case 'sessions.focusTerminal': {
        const s = this.session(device, p.sessionId), project = this.projectFor(device, s.cwd);
        const link = this.core.store.get<any>('link:' + s.id, null), address = link?.address;
        if (s.mode !== 'linked' || typeof address !== 'string' || !/^0x[0-9a-f]+$/i.test(address)) throw remoteError('DESKTOP_UNAVAILABLE', 'The desktop cannot identify this conversation’s terminal window. Switch to it on the desktop.');
        const check = () => { this.category(device, project.id, 'windows'); }; check();
        if (!(await windows()).some((w: any) => w.address === address)) throw remoteError('DESKTOP_UNAVAILABLE', 'That terminal window is no longer open.');
        check(); return { message: await desktopAction('windows.focus', { address }, this.category(device, project.id, 'windows').settings, undefined, check) };
      }
      case 'desktop.workspace': {
        this.require(device, 'desktop.control'); const project = this.project(device, p.projectId);
        const unavailable = { state: 'unavailable', freshness: 'unknown', reason: 'Workspace awareness is off or unavailable on the desktop.' };
        if (!this.core.telemetry.status.enabled || !this.core.settings.memory.enabled || this.core.settings.paused) return unavailable;
        const snapshot = await this.core.memory.service.call('workspace').catch(() => null); this.current(device);
        const current = snapshot?.current; if (!current) return unavailable;
        const unknown = (Array.isArray(snapshot.unknown) ? snapshot.unknown : []).filter((item: unknown) => typeof item === 'string' && /^[a-z_]{1,40}$/.test(item)).slice(0, 8);
        if (current.freshness !== 'fresh' || typeof current.cwd !== 'string') return { state: 'unknown', freshness: String(current.freshness || 'unknown'), unknown };
        const rel = relative(project.path, current.cwd), inside = isInside(project.path, current.cwd);
        return inside ? { state: 'in-project', freshness: 'fresh', relativePath: (rel || '.').slice(0, 300), verifiedCheckout: !!current.checkout, unknown } : { state: 'elsewhere', freshness: 'fresh', unknown: [] };
      }
      case 'memory.health': {
        this.require(device, 'memory.read'); this.memorySession(device, p.sessionId);
        const status = this.core.memory.summary(), health = this.core.settings.memory.enabled ? await this.core.memory.service.call('health').catch(() => null) : null; this.current(device);
        return { enabled: this.core.settings.memory.enabled && !this.core.settings.paused, state: String(status.state).slice(0, 40),
          degraded: !!(status.error || status.warning || health?.extraction_error || health?.embedding_error || health?.maintenance_error),
          extraction: !health ? 'unknown' : health.extraction_error ? 'failing' : 'ok', embedding: !health ? 'unknown' : health.embedding_error ? 'failing' : 'ok',
          projections: (Array.isArray(health?.projections) ? health.projections : []).slice(0, 8).map((x: any) => ({ backend: String(x.backend).slice(0, 40), status: String(x.status).slice(0, 40) })) };
      }
      case 'messages.bookmarks': {
        const scoped = new Map(this.core.store.sessions().filter(s => this.inScope(device, s) && !s.temporary && (!p.sessionId || s.id === p.sessionId)).map(s => [s.id, s]));
        if (p.sessionId && !scoped.size) throw remoteError('SCOPE_DENIED', 'Session is not available to this device.');
        const items = [];
        for (const bookmark of this.core.store.bookmarks()) {
          if (items.length >= p.limit) break; const s = scoped.get(bookmark.sessionId); if (!s) continue;
          try { items.push({ ...mobileMessage(this.core.store, s.id, bookmark.messageId), sessionTitle: s.title.slice(0, 100) }); } catch {}
        }
        return { items };
      }
      case 'providers.models': {
        this.require(device, 'chat.read'); const session = p.connectionId ? { provider: p.provider, connectionId: p.connectionId } as Session : p.sessionId ? this.session(device, p.sessionId) : undefined;
        if (session && session.provider !== p.provider) throw remoteError('INVALID_ARGUMENT', 'Choose this session’s provider.');
        if (isApiProvider(p.provider)) { const access = this.apiAccess(device, p.provider, session); if (!access.remoteExecution) throw remoteError('SCOPE_DENIED', access.remoteUnavailableReason!); }
        else if (p.provider !== 'ollama') this.require(device, 'providers.execute');
        const host = session?.ollama?.host || this.core.settings.ollama.host;
        if (p.provider === 'ollama' && !this.ollamaAccountAllowed(device, session || { provider: 'ollama', ollama: { host } } as Session)) throw remoteError('SCOPE_DENIED', 'This Ollama server is not granted to the device.');
        const currentOllama = p.provider === 'ollama' && ollamaHost(this.core.settings.ollama.host) === ollamaHost(host);
        const route = p.provider === 'compatible' ? this.compatibleRoute(session) : undefined;
        if (p.connectionId && !isApiProvider(p.provider) && !this.owner(device) && !(p.provider === 'ollama' && device.apiConnections?.includes(p.connectionId))) throw remoteError('SCOPE_DENIED', 'Choose a granted provider account.');
        const use = p.listing && p.operation && p.operation !== 'chat' && isApiProvider(p.provider) ? await this.core.modelChoices.choices({ provider: p.provider, operation: p.operation, refresh: true, ...(session?.connectionId ? { connectionId: session.connectionId } : {}), ...(p.task ? { task: p.task } : {}) }) : undefined;
        if (p.operation === 'inference' && !use) throw remoteError('INVALID_ARGUMENT', 'Choose Hugging Face for a task.');
        const operation = p.operation === 'inference' ? undefined : p.operation;
        const models: any[] = use ? use.models : p.connectionId ? await this.core.accountModels(this.core.chatConnections.get(p.connectionId, p.provider), operation) : operation && operation !== 'chat' && isApiProvider(p.provider) ? await apiModels(p.provider, this.core.accountAccess(p.provider, session?.connectionId), operation) : currentOllama ? await this.core.refreshProviderModels('ollama') : p.provider === 'ollama' ? await ollamaModels(host) : session ? await this.core.sessionModels(session) : await this.core.refreshProviderModels(p.provider);
        this.current(device);
        if (isApiProvider(p.provider)) {
          const now = session?.id ? this.core.store.session(session.id) : session, access = this.apiAccess(device, p.provider, now);
          if (!access.remoteExecution) throw remoteError('AUTH_REVOKED', access.remoteUnavailableReason!);
          if (route && this.compatibleRoute(now).revision !== route.revision) throw remoteError('REVISION_CONFLICT', 'The conversation’s connection changed while its models loaded. Try again.');
        }
        const declared = route?.endpoint ? [...(route.endpoint.tools ? ['tools'] : []), ...(route.endpoint.images ? ['vision'] : [])] : undefined;
        const items = declared ? models.map(model => ({ ...model, capabilities: declared })) : models;
        const fitting = compactModels(items, 850_000).items;
        const problem = use?.problem && !use.unlisted ? this.owner(device) ? use.problem : 'The desktop could not load this list.' : undefined;
        return p.listing ? { items: fitting, unlisted: use ? use.unlisted === true : (models as { unlisted?: boolean }).unlisted === true, ...(problem ? { problem } : {}) } : fitting;
      }
      case 'sessions.configure': {
        this.require(device, 'chat.write'); const s = this.session(device, p.sessionId);
        if (isApiProvider(s.provider)) { const access = this.apiAccess(device, s.provider, s); if (!access.remoteExecution) throw remoteError('SCOPE_DENIED', access.remoteUnavailableReason!); }
        if (!this.canConfigure(device, s)) throw remoteError('PROVIDER_POLICY_UNSAFE', 'This session cannot be configured from this device while it is active, detached, or outside restricted provider policy.');
        if ((s.configRevision || '0') !== p.expectedConfigRevision) throw remoteError('REVISION_CONFLICT', 'Session configuration changed.');
        const route = this.routeRevision(s);
        if (p.expectedRouteRevision !== undefined && p.expectedRouteRevision !== route) throw remoteError('REVISION_CONFLICT', 'This conversation’s connection changed on the desktop. Review it and try again.');
        this.apiModel(s.provider, p.model);
        const destination = { ...s, model: p.model, connectionId: p.connectionId ?? s.connectionId, api: { ...s.api, tools: s.api?.tools || false, options: p.providerOptions ?? s.api?.options } };
        const checkDestination = () => {
          if (isApiProvider(s.provider) && !this.apiAccess(device, s.provider, destination).remoteExecution || s.provider === 'ollama' && !this.ollamaAccountAllowed(device, destination)) throw remoteError('SCOPE_DENIED', 'The selected account or hosted tools are not granted to this phone.');
        };
        checkDestination();
        const availability = this.toolsAvailability(destination);
        if (p.tools === true && availability.toolsAvailable === false) throw remoteError('INVALID_ARGUMENT', availability.toolsUnavailableReason!);
        const project = this.projectFor(device, s.cwd), execution = this.execution(device, project);
        return this.sessionDto(device, await this.core.configureSession({ id: s.id, model: p.model, connectionId: p.connectionId, destinationReviewed: p.destinationReviewed, providerOptions: p.providerOptions, ...(p.effort !== undefined ? { effort: p.effort } : {}), ...(p.tools !== undefined ? { tools: p.tools } : {}), trusted: true, expectedConfigRevision: p.expectedConfigRevision }, () => { this.current(device); checkDestination(); const current = this.session(device, s.id); if (!this.canConfigure(device, current)) throw remoteError('AUTH_REVOKED', 'Remote configuration authority changed.'); if ((current.configRevision || '0') !== p.expectedConfigRevision) throw remoteError('REVISION_CONFLICT', 'Session configuration changed.'); this.assertRoute(device, s.id, route); }, execution));
      }
      case 'approvals.list': return this.snapshot(device).approvals;
      case 'approvals.get': return this.approvalDto(device, this.approval(device, p.approvalId).a);
      case 'approvals.preview': return this.media.preview(device, p);
      case 'attachments.begin': return this.media.begin(device, p);
      case 'attachments.status': return this.media.dto(this.media.get(device, p.attachmentId));
      case 'attachments.commit': return this.media.commit(device, p);
      case 'attachments.abort': return this.media.abort(device, p.attachmentId);
      case 'attachments.read': return this.media.read(device, p);
      case 'approvals.answer': {
        const { a, session } = this.approval(device, p.approvalId), dto = this.approvalDto(device, a);
        let verifiedImage: Buffer | undefined;
        if (dto.revision !== p.revision || dto.digest !== p.digest) throw remoteError('REVISION_CONFLICT', 'This proposal changed; review it again.');
        if (!['deny', 'cancel'].includes(p.choice)) {
          if (this.role(device) === 'observer') throw remoteError('SCOPE_DENIED', 'This phone observes only: it can Deny, not allow.');
          if (!dto.canAnswer) throw remoteError('PROVIDER_POLICY_UNSAFE', 'This request needs desktop review.');
          this.core.settingsFor(session.id); if (this.core.settings.paused) throw remoteError('POLICY_PAUSED', 'Desktop actions are paused.');
          if (a.kind === 'image') {
            if (!p.imageDigest || !a.image || !this.media.previewReviewed(device, a.id, p.imageDigest)) throw remoteError('REVISION_CONFLICT', 'Review the current capture before sharing.');
            verifiedImage = await readFile(a.image);
            if (bytesDigest(verifiedImage) !== p.imageDigest) throw remoteError('REVISION_CONFLICT', 'Review the current capture before sharing.');
            this.current(device); if (this.core.approvals.get(a.id)?.value !== a) throw remoteError('APPROVAL_GONE', 'Capture request ended.'); this.core.settingsFor(session.id);
          }
          if (this.core.settings.paused) throw remoteError('POLICY_PAUSED', 'Desktop actions are paused.');
          if (!this.approvalDto(device, a).canAnswer) throw remoteError('PROVIDER_POLICY_UNSAFE', 'This request needs desktop review.');
        }
        return this.core.answer({ id: a.id, choice: p.choice, answers: p.answers, ...(verifiedImage ? { verifiedImage } : {}) });
      }
      case 'commands.status': return this.registry.status(device.id, p.commandId);
      case 'activity.list': this.session(device, p.sessionId); return mobilePage(this.core.store, p.sessionId, undefined, p.limit, true).items;
      case 'activity.page': this.session(device, p.sessionId); return mobilePage(this.core.store, p.sessionId, p.before, p.limit, true);
      case 'permissions.get': return this.permissions(device);
      case 'permissions.pause': await this.core.updateSettings({ paused: true }); return true;
      case 'devices.self': return { actionAuthentication: device.actionAuthentication || 'biometric', id: device.id, name: device.name, expiresAt: device.lifetime === 'until-revoked' ? null : device.expiresAt, lifetime: device.lifetime || 'expires', role: this.role(device), storedRole: deviceRole(device.role), workingProfile: workingProfile(device.profile), scopeVersion: device.scopeVersion, caps: device.caps, categories: device.categories, scriptIds: device.scriptIds, projects: this.ownerDevice(device) ? this.projects(device) : device.projects, ollamaHosts: device.ollamaHosts };
      case 'permissions.reduce': {
        const current = this.current(device); if (p.expectedScopeVersion !== current.scopeVersion) throw remoteError('REVISION_CONFLICT', 'Device access changed. Review it again.');
        const subset = (requested: unknown, granted: string[]) => { if (requested === undefined) return [...granted]; if (!Array.isArray(requested) || requested.some(v => typeof v !== 'string' || !granted.includes(v))) throw remoteError('SCOPE_DENIED', 'Mobile permission changes can only remove existing access.'); return [...new Set(requested)] as string[]; };
        if (deviceRole(current.role) === 'owner' && [p.caps, p.categories, p.scriptIds, p.projectIds, p.ollamaHosts].some(value => value !== undefined)) throw remoteError('SCOPE_DENIED', 'An owner phone reduces its access by switching to limited access.');
        const projectIds = subset(p.projectIds, current.projects.map(project => project.id));
        const ceiling = current.lifetime === 'until-revoked' ? Number.POSITIVE_INFINITY : current.expiresAt ?? 0, expiresAt = p.expiresAt ?? (current.lifetime === 'until-revoked' ? undefined : current.expiresAt);
        if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || expiresAt > ceiling)) throw remoteError('SCOPE_DENIED', 'Expiry can only be shortened.');
        const { lifetime: _lifetime, expiresAt: _expiry, ...base } = current;
        const next = { ...base, ...(expiresAt === undefined ? { lifetime: 'until-revoked' as const } : { expiresAt }), caps: subset(p.caps, current.caps), categories: subset(p.categories, current.categories), scriptIds: subset(p.scriptIds, current.scriptIds), projects: current.projects.filter(project => projectIds.includes(project.id)), ollamaHosts: subset(p.ollamaHosts, current.ollamaHosts || []), scopeVersion: String(BigInt(current.scopeVersion) + 1n) };
        this.registry.saveDevice(next); this.abortActions(device.id);
        this.registry.audit({ deviceId: device.id, operation: 'permissions.reduce', decision: 'reduced', scopeVersion: next.scopeVersion });
        setImmediate(() => this.scopeReduced?.(device.id));
        return { scopeVersion: next.scopeVersion, reconnectRequired: true, caps: next.caps, categories: next.categories, scriptIds: next.scriptIds, projectIds: next.projects.map(project => project.id), ollamaHosts: next.ollamaHosts, expiresAt: expiresAt ?? null, lifetime: expiresAt === undefined ? 'until-revoked' : 'expires' };
      }
      case 'wake.status': return this.wake.status(device.id);
      case 'wake.register': return this.wake.register(device, p);
      case 'wake.clear': return this.wake.unregister(device);
      case 'devices.selfRevoke': setImmediate(() => void this.revoke(device.id)); return true;
      case 'devices.setSelfRole': {
        const current = this.current(device); if (p.expectedScopeVersion !== current.scopeVersion) throw remoteError('REVISION_CONFLICT', 'This phone’s access changed. Review it again.');
        const rank = { observer: 0, limited: 1, owner: 2 } as const, from = deviceRole(current.role);
        if (rank[p.role as 'limited' | 'observer'] >= rank[from]) throw remoteError('SCOPE_DENIED', 'A phone can only lower its own access. Raise it on the desktop.');
        const paths = current.projects.length ? current.projects.map(project => project.path) : [...new Set(this.core.store.sessions().filter(s => s.remote?.deviceId === device.id || s.remoteOrigin?.deviceId === device.id).map(s => s.cwd))].slice(0, 32);
        if (!paths.length) throw remoteError('INVALID_ARGUMENT', 'Choose this phone’s projects on the desktop when limiting it.');
        const next = this.roleChange?.({ id: device.id, role: p.role, confirmed: true, projectPaths: paths });
        if (!next) throw remoteError('INVALID_ARGUMENT', 'The desktop could not change this phone’s access.');
        setImmediate(() => this.roleReduced?.(device.id, from === 'owner'));
        return { role: deviceRole(next.role), scopeVersion: next.scopeVersion, reconnectRequired: true };
      }
      case 'settings.get': this.require(device, 'chat.read'); return this.settings(device);
      case 'settings.patch': {
        this.require(device, 'settings.write'); if (this.core.store.get('settingsRevision', '0') !== p.expectedRevision) throw remoteError('REVISION_CONFLICT', 'Settings changed. Reload before saving.');
        if (p.defaultModel !== undefined && !this.ollamaAllowed(device, this.core.settings.ollama.host)) throw remoteError('SCOPE_DENIED', 'This Ollama server is not granted to the device.');
        await this.core.updateSettings({ expectedRevision: p.expectedRevision, ...(p.personality !== undefined ? { personality: p.personality } : {}), ...(p.defaultModel !== undefined ? { ollama: { ...this.core.settings.ollama, model: p.defaultModel } } : {}), ...(p.searchProvider !== undefined ? { webSearch: { ...this.core.settings.webSearch, provider: p.searchProvider } } : {}) }); return this.settings(device);
      }
      case 'desktop.apps': { this.category(device, p.projectId, 'apps'); const apps = await applications(); this.category(device, p.projectId, 'apps'); return apps; }
      case 'desktop.windows': { this.category(device, p.projectId, 'windows'); const items = await windows(); this.category(device, p.projectId, 'windows'); return items.map((w: any) => ({ address: w.address, title: w.title, app: w.class, workspace: w.workspace?.id })); }
      case 'desktop.status': {
        this.require(device, 'desktop.control'); const project = this.project(device, p.projectId), settings = ordinarySettings(this.core.settings, this.execution(device, project)), has = (c: string) => categoryEnabled(settings, c);
        const result = { audio: has('audio') ? await audioStatus() : { available: false }, media: has('media') ? await mediaStatus().catch(() => ({ available: false })) : { available: false },
          timers: has('timers') ? this.core.store.timers().filter(t => t.remoteProjectId === project.id) : [], capture: has('capture'),
          missing: dependencyReport().filter(d => !d.available && !!dependencyCategory[d.name] && has(dependencyCategory[d.name])).map(d => ({ name: d.name, feature: d.feature })), scripts: has('scripts') ? settings.scripts.map(s => ({ ...s, definitionDigest: digest(s) })) : [], actions: actionDefinitions.filter(d => has(d.category) && d.category !== 'capture') };
        for (const category of settings.categories) if (has(category)) this.category(device, p.projectId, category); return result;
      }
      case 'desktop.execute': {
        const def = validateAction(p.action, p.args), { project, settings } = this.category(device, p.projectId, def.category);
        if ([...this.actions.values()].filter(a => a.deviceId === device.id).length >= 1) throw remoteError('SESSION_BUSY', 'Wait for this device’s active desktop action.');
        const controller = new AbortController(), executionId = randomUUID();
        const check = () => { controller.signal.throwIfAborted(); const current = this.category(device, p.projectId, def.category).settings; if (p.action === 'script.run' && digest(current.scripts.find(s => s.id === p.args.id)) !== p.definitionDigest) throw remoteError('REVISION_CONFLICT', 'The saved script changed.'); if (p.action === 'files.open') { const path = realpathSync(p.args.path), rel = relative(project.path, path); if (!isInside(project.path, path)) throw remoteError('SCOPE_DENIED', 'File is outside the approved project.'); p.args.path = path; } };
        this.actions.set(executionId, { deviceId: device.id, controller, check });
        try {
          if (def.category === 'capture') throw remoteError('SCOPE_DENIED', 'Start captures with captures.start; the desktop action needs someone at the desktop.');
          if (p.action === 'files.open') { const path = await realpath(p.args.path), rel = relative(project.path, path); if (!isInside(project.path, path)) throw remoteError('SCOPE_DENIED', 'File is outside this approved project.'); p.args = { path }; }
          if (p.action === 'script.run') { const script = settings.scripts.find(s => s.id === p.args.id); if (!script || digest(script) !== p.definitionDigest) throw remoteError('REVISION_CONFLICT', 'Saved script changed or is not granted.'); }
          if (p.action === 'media.control' && !p.args.player) throw remoteError('INVALID_ARGUMENT', 'Choose the exact media player shown during review.');
          if (p.action.startsWith('windows.') && p.args.address && !(await windows()).some((w: any) => w.address === p.args.address)) throw remoteError('DESKTOP_UNAVAILABLE', 'That window no longer exists.');
          const current = this.category(device, p.projectId, def.category).settings;
          if (p.action === 'script.run' && digest(current.scripts.find(s => s.id === p.args.id)) !== p.definitionDigest) throw remoteError('REVISION_CONFLICT', 'Script changed during review.');
          if (p.action === 'timer.start') { const timer = { id: randomUUID(), label: p.args.label || 'Timer', due: Date.now() + p.args.minutes * 60000, remoteProjectId: project.id }; this.core.store.timer(timer); this.core.changed(); return timer; }
          const result = await desktopAction(p.action, p.args, current, controller.signal, check); if (def.readOnly) check(); return result;
        } finally { this.actions.delete(executionId); }
      }
      case 'captures.start': return this.captures.start(device, p);
      case 'captures.status': return this.captures.dto(this.captures.owned(device, p.captureId));
      case 'captures.preview': return this.media.previewCapture(device, p.captureId);
      case 'captures.discard': return this.captures.discard(device, p.captureId);
      case 'captures.attach': return this.media.fromCapture(device, p);
      case 'timers.cancel': { this.category(device, p.projectId, 'timers'); if (!this.core.store.timers().some(t => t.id === p.timerId && t.remoteProjectId === p.projectId)) throw remoteError('SCOPE_DENIED', 'Timer is not available in this project.'); this.core.store.removeTimer(p.timerId); this.core.changed(); return true; }
      case 'memory.list': case 'memory.retrieve': case 'memory.save': {
        this.require(device, method === 'memory.save' ? 'memory.write' : 'memory.read'); const session = this.memorySession(device, p.sessionId);
        if ([...this.actions.values()].some(a => a.deviceId === device.id)) throw remoteError('SESSION_BUSY', 'Wait for this device’s active operation.');
        const controller = new AbortController(), check = () => { this.current(device); if (this.core.settings.paused || !this.core.settings.memory.enabled) throw remoteError('POLICY_PAUSED', 'Memory is disabled or paused.'); controller.signal.throwIfAborted(); };
        check(); const executionId = randomUUID(); this.actions.set(executionId, { deviceId: device.id, controller, check });
        try {
          const result = method === 'memory.list' ? await this.core.memory.list(session, p.kind, p.offset, p.filter) : method === 'memory.retrieve' ? await this.core.memory.recall(session, p.query, controller.signal) : await this.core.memory.save(session, p.text, p.id, p.expectedRevision === undefined ? undefined : Number(p.expectedRevision), false, controller.signal, check);
          if (method === 'memory.save') return result;
          check(); if (result && typeof result === 'object') { const { host, ...safe } = result as any; return safe; } return result;
        } finally { this.actions.delete(executionId); }
      }
      default: return ownerOperations[method] ? this.ownerOps.dispatch(device, method, p) : this.parity.dispatch(device, method, p);
    }
  }
}

export function safeError(error: any) {
  const code = typeof error?.code === 'string' && /^[A-Z_]+$/.test(error.code) ? error.code : 'INVALID_ARGUMENT';
  const messages: Record<string, string> = { INVALID_ARGUMENT: 'The request could not be completed. Review the input and desktop diagnostics.', PROVIDER_POLICY_UNSAFE: 'Provider restrictions could not be verified. Continue on the desktop.', REVISION_CONFLICT: 'The resource changed. Reload and review before trying again.', SCOPE_DENIED: 'This device does not have access to that operation.', SESSION_BUSY: 'This session is busy. Stop it or wait.', APPROVAL_GONE: 'This request has already ended.', AUTH_REVOKED: 'Device access expired or was revoked.', OUTCOME_UNKNOWN: 'The outcome is unknown; it will not be replayed.', MINECRAFT_DISABLED: 'Minecraft tools are turned off on the desktop.', CATEGORY_DISABLED: 'This desktop category is disabled.', POLICY_PAUSED: 'Desktop actions are paused.', IDEMPOTENCY_CONFLICT: 'This command ID belongs to different input.',
    ATTACHMENT_INVALID: 'The desktop no longer has this image. Upload it again before sending.', LIMIT_EXCEEDED: 'A desktop limit was reached. Wait for active work to finish or remove older items.', SCOPE_CHANGED: 'This phone’s access changed. Reconnect to refresh it.', REMOTE_DISABLED: 'Remote access is turned off on the desktop.', PAIRING_PENDING: 'The desktop is finishing a pairing replacement. Try again shortly.', UNAUTHENTICATED: 'The desktop could not verify this request. Review it and try again.', AUTH_EXPIRED: 'This phone’s sign-in expired. Reconnecting.', DESKTOP_UNAVAILABLE: 'That desktop item is no longer available. Refresh and try again.', DEPENDENCY_UNAVAILABLE: 'A desktop service this needs is unavailable.', PROVIDER_UNAVAILABLE: 'The provider is unavailable on the desktop.' };
  const authored = error?.remote === true && typeof error.message === 'string' ? error.message.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 400) : '';
  return { code, message: authored || messages[code] || 'The desktop could not complete this operation.', retryable: false };
}
