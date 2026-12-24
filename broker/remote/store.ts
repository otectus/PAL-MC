import { randomUUID } from 'node:crypto';
import type { Store } from '../store.ts';
import { DEFAULT_PORT, digest } from './crypto.ts';
import { remoteError } from '../execution.ts';
import { deviceRole, lapsed, type DeviceRole, type WorkingProfile } from '../authority.ts';

export type Project = {id:string;name:string;path:string;revision?:string};
export type Device = {id:string;name:string;connectionKey:string;actionKey:string;keyVersion:number;scopeVersion:string;
  actionAuthentication?:'biometric'|'trusted-device';replacesDeviceId?:string;replacementPending?:boolean;
  /**
   * What this phone may control (authority.ts): observer, limited or owner.
   * Authentication (keys, signing mode) is separate and unchanged by a role change.
   */
  role?:DeviceRole;
  /** 'until-revoked': no expiry (owner phones by default); otherwise `expiresAt` applies. */
  lifetime?:'until-revoked';
  /** An owner phone's working profile and its revision (changes never disconnect the phone). */
  profile?:WorkingProfile;profileRevision?:string;
  /**
   * Transient, never stored: the role this connection negotiated. An owner phone acts as an owner only after
   * its client declared `owner.policy.v1`; an older client keeps the limited behaviour it understands.
   */
  connectionRole?:DeviceRole;
  createdAt:number;expiresAt?:number;revokedAt?:number;lastSeen?:number;projects:Project[];caps:string[];categories:string[];scriptIds:string[];ollamaHosts:string[];
  /** Hosted API providers this phone may run (with the providers.api grant); the compatible endpoint is bound to the origin granted. */
  apiProviders?:string[];apiConnections?:string[];apiRouteGrants?:Record<string,string>;compatibleEndpoint?:string;
  /** The phone that promoted or approved this one, when an owner phone enrolled it. */
  enrolledBy?:string;
  /** How this phone asked to be woken, and whether the owner allowed it (wake.ts). */
  wake?:import('./wake.ts').WakeRegistration};
export type RemoteConfig = {enabled:boolean;addresses:string[];port:number;name:string;
  /** Announce the gateway on the local network, so a paired phone can find its address. Off unless chosen. */
  discovery?:boolean};
export class RemoteStore {
  store: Store; epoch=randomUUID();
  constructor(store: Store) {
    this.store=store;
    const version = store.get('remoteSchema',0);
    if (version>2) throw new Error('Unsupported remote database version');
    store.db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS remote_devices(id TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS remote_pair_offers(id TEXT PRIMARY KEY,data TEXT NOT NULL,expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS remote_commands(device TEXT NOT NULL,id TEXT NOT NULL,digest TEXT NOT NULL,method TEXT NOT NULL,data TEXT NOT NULL,time INTEGER NOT NULL,PRIMARY KEY(device,id));
      CREATE TABLE IF NOT EXISTS remote_journal(seq INTEGER PRIMARY KEY AUTOINCREMENT,device TEXT NOT NULL,time INTEGER NOT NULL,data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS remote_journal_device ON remote_journal(device,seq);
      CREATE TABLE IF NOT EXISTS remote_audit(seq INTEGER PRIMARY KEY AUTOINCREMENT,time INTEGER NOT NULL,data TEXT NOT NULL);
      COMMIT;`);
    if (version<2) this.migrateRoles();
    store.set('remoteSchema',2);
    if (!store.get('remoteLineage','')) store.set('remoteLineage',randomUUID());
    if (!store.get('remoteCursorKey','')) store.set('remoteCursorKey',randomUUID()+randomUUID());
    for (const row of store.db.prepare('SELECT device,id,data FROM remote_commands').all()) {
      const value=JSON.parse(String(row.data));
      if (['accepted','running'].includes(value.status)) this.finish(String(row.device),String(row.id),{status:'unknown',error:{code:'OUTCOME_UNKNOWN',message:'The broker restarted; this operation will not be replayed.'}});
    }
    this.prune();
  }
  private migrateRoles() {
    const db=this.store.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of db.prepare('SELECT id,data FROM remote_devices').all()) {
        const device=JSON.parse(String(row.data));
        if (device.role===undefined) {device.role='limited';db.prepare('UPDATE remote_devices SET data=? WHERE id=?').run(JSON.stringify(device),String(row.id));}
      }
      db.prepare('INSERT INTO remote_audit(time,data) VALUES (?,?)').run(Date.now(),JSON.stringify({operation:'schema.roles',decision:'migrated'}));
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  config(): RemoteConfig {
    return this.store.get('remoteConfig',{enabled:false,addresses:[],port:DEFAULT_PORT,name:'PAL for MC'});
  }
  configure(config: RemoteConfig) { this.store.set('remoteConfig',config); }
  devices(): Device[] { return this.store.db.prepare('SELECT data FROM remote_devices').all().map(r=>JSON.parse(String(r.data))); }
  device(id: string): Device | undefined { const r=this.store.db.prepare('SELECT data FROM remote_devices WHERE id=?').get(id);return r?JSON.parse(String(r.data)):undefined; }
  live(id: string) { const d=this.device(id); return d && !d.revokedAt && !lapsed(d) ? d : undefined; }
  /** The connection's transient role is never stored. */
  saveDevice(d: Device) { const {connectionRole:_transient,...stored}=d;this.store.db.prepare('INSERT OR REPLACE INTO remote_devices VALUES (?,?)').run(d.id,JSON.stringify(stored)); }
  /** The role this device acts under on a connection: owner only once its client negotiated owner policy. */
  static effectiveRole(device: Pick<Device,'role'|'connectionRole'>): DeviceRole {
    const stored=deviceRole(device.role);
    return stored==='owner'&&device.connectionRole!=='owner'?'limited':stored;
  }
  audit(event: {deviceId?:string;operation:string;commandId?:string;argsDigest?:string;decision:string;scope?:string;authSessionId?:string;sessionId?:string;projectId?:string;turnId?:string;scopeVersion?:string;policyRevision?:string;reason?:string}) {
    this.store.db.prepare('INSERT INTO remote_audit(time,data) VALUES (?,?)').run(Date.now(),JSON.stringify(event));
  }
  prior(deviceId:string,commandId:string,method:string,params:unknown) {
    const row=this.store.db.prepare('SELECT digest,method,data FROM remote_commands WHERE device=? AND id=?').get(deviceId,commandId);
    if (!row)return undefined;
    if(row.digest!==digest(params)||row.method!==method)throw remoteError('IDEMPOTENCY_CONFLICT','This command ID belongs to another operation.');
    return this.visible(deviceId,JSON.parse(String(row.data)));
  }
  accept(deviceId:string,commandId:string,method:string,params:unknown) {
    const result={commandId,status:'accepted',scopeVersion:this.live(deviceId)?.scopeVersion};
    this.store.db.prepare('INSERT INTO remote_commands VALUES (?,?,?,?,?,?)').run(deviceId,commandId,digest(params),method,JSON.stringify(result),Date.now());
    this.audit({deviceId,commandId,operation:method,argsDigest:digest(params),decision:'accepted'});
    return result;
  }
  finish(deviceId:string,commandId:string,value:unknown) {
    const row=this.store.db.prepare('SELECT data FROM remote_commands WHERE device=? AND id=?').get(deviceId,commandId);
    const scopeVersion=row?JSON.parse(String(row.data)).scopeVersion:undefined;
    this.store.db.prepare('UPDATE remote_commands SET data=? WHERE device=? AND id=?').run(JSON.stringify({commandId,...value as object,scopeVersion}),deviceId,commandId);
  }
  status(deviceId:string,commandId:string) {
    const row=this.store.db.prepare('SELECT data FROM remote_commands WHERE device=? AND id=?').get(deviceId,commandId);
    return row?this.visible(deviceId,JSON.parse(String(row.data))):{commandId,status:'unknown',error:{code:'OUTCOME_UNKNOWN',message:'No retained acceptance record. Review before trying a new command.'}};
  }
  private visible(deviceId:string,value:any) {
    const {scopeVersion,...result}=value,current=this.live(deviceId);
    if(!scopeVersion||!current||scopeVersion!==current.scopeVersion)return {commandId:value.commandId,status:value.status==='failed'?'failed':value.status,redacted:true,...(value.status==='failed'?{error:{code:'SCOPE_CHANGED',message:'The outcome belongs to an earlier device grant.'}}:{})};
    return result;
  }
  journal(deviceId:string,entry:unknown) {
    const r=this.store.db.prepare('INSERT INTO remote_journal(device,time,data) VALUES (?,?,?)').run(deviceId,Date.now(),JSON.stringify(entry));
    return Number(r.lastInsertRowid);
  }
  highWater(deviceId:string) {
    const r=this.store.db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM remote_journal WHERE device=?').get(deviceId);
    return Number(r?.seq||0);
  }
  prune() {
    const now=Date.now(),cmdCut=now-7*86400000,journalCut=now-86400000,auditCut=now-30*86400000;
    this.store.db.prepare('DELETE FROM remote_pair_offers WHERE expires<?').run(now);
    this.store.db.prepare('DELETE FROM remote_commands WHERE time<?').run(cmdCut);
    this.store.db.prepare('DELETE FROM remote_journal WHERE time<?').run(journalCut);
    this.store.db.prepare('DELETE FROM remote_audit WHERE time<?').run(auditCut);
  }
}
