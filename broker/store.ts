import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { chmodSync, existsSync } from 'node:fs';
import { paths, privateDir } from './paths.ts';
import { defaultSettings } from './types.ts';
import { storedTimeSettings } from './time.ts';
import { assistantIdentity, defaultAssistantName, defaultPersonality, formerPalPersonality, legacyDefaultPersonality } from './personality.ts';
import { quotaView } from './quota.ts';
import type { Session, Message, Settings, SessionFolder, AgentActivity } from './types.ts';
const activeAgent=(agent:AgentActivity)=>['starting','running','waiting'].includes(agent.status);
function withoutRetiredAvatarAppearance(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const { avatarRenderer: _avatarRenderer, avatarModel: _avatarModel, avatarQuality: _avatarQuality, ...settings } = value as Record<string, unknown>;
  return settings;
}
/**
 * The session row every client receives on each state change. Busy and selected (attention)
 * sessions carry their whole agent list; an idle session keeps only agents still active, so a
 * finished delegation's history never rides along in every later snapshot. Agent text is bounded
 * the same way the mobile transport bounds it; the store keeps the complete record.
 */
export function snapshotRow(s:Session,full:boolean):Session {
  // Only selected conversations carry composer content. Full text stays in storage and
  // session.hydrate; active/temporary status never opts a large draft into every snapshot.
  if (!full) s = {...s, draft: '', draftAttachments: [], view: undefined, draftIncluded: false} as Session;
  else s = {...s, draftIncluded: true} as Session;
  // A usage-limit wait keeps its authority and request references to itself; clients see when it resumes. The key is
  // always present: the desktop's session list merges each new row into the old one, so an absent key would keep a stale wait.
  { const { quotaWait, ...rest } = s; s = { ...rest, quotaWait: quotaView(quotaWait) ?? null } as unknown as Session; }
  if(!s.agents?.length)return s;
  const busy=['starting','working','waiting','stopping'].includes(s.status);
  const agents=(full||busy?s.agents:s.agents.filter(activeAgent)).map(a=>{
    const task=a.task&&a.task.length>1000?a.task.slice(0,1000):a.task,detail=a.detail&&a.detail.length>2000?a.detail.slice(0,2000):a.detail;
    return task===a.task&&detail===a.detail?a:{...a,...(task===undefined?{}:{task}),...(detail===undefined?{}:{detail})};
  });
  if(agents.length)return {...s,agents};
  const {agents:_agents,...rest}=s;return rest as Session;
}
export class Store {
  db: DatabaseSync;
  volatile = new DatabaseSync(':memory:');
  directory: string;
  private sessionsRevision=0;
  catalogRevision=0;
  private snapshotCache?:{revision:number;selected:string;rows:Session[]};
  constructor(directory = paths().state) {
    this.directory = directory;
    this.volatile.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE messages(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,data TEXT NOT NULL);
      CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);`);
    privateDir(directory);
    const current = join(directory, 'pal.sqlite'), legacy = join(directory, 'cere.sqlite');
    const file = existsSync(current) || !existsSync(legacy) ? current : legacy, existed = existsSync(file);
    this.db = new DatabaseSync(file); chmodSync(file, 0o600);
    // secure_delete zeroes what a change frees: a passage memory erasure scrubs from a long message would
    // otherwise stay readable in the freed overflow pages.
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY,session_id TEXT NOT NULL,data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS messages_session ON messages(session_id);
      CREATE TABLE IF NOT EXISTS activity (id INTEGER PRIMARY KEY,time INTEGER,data TEXT);
      CREATE TABLE IF NOT EXISTS timers (id TEXT PRIMARY KEY,data TEXT NOT NULL);`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL, session_id TEXT NOT NULL,
      text TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL,
      embedding_key TEXT NOT NULL DEFAULT '', vector TEXT);
      CREATE INDEX IF NOT EXISTS memories_scope ON memories(scope,kind,updated);`);
    this.db.prepare('INSERT OR IGNORE INTO meta VALUES (?,?)').run('schema', '1');
    const version = this.get<string | number>('schema', '1');
    if (version !== 1 && version !== '1') throw new Error('Unsupported database version');
    // Additive migration: old clients can still read sessions; new indexes contain no
    // transcript copies, so forgetting continues to use the canonical message rows.
    this.db.exec(`CREATE TABLE IF NOT EXISTS session_folders (id TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS projects (cwd TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS message_bookmarks (message_id TEXT PRIMARY KEY,session_id TEXT NOT NULL,created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS mc_links (
        id TEXT PRIMARY KEY,
        source_cwd TEXT NOT NULL,
        target_path TEXT NOT NULL,
        dev INTEGER NOT NULL,
        ino INTEGER NOT NULL,
        policy_json TEXT NOT NULL,
        created INTEGER NOT NULL,
        updated INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mc_links_source ON mc_links(source_cwd);
      CREATE INDEX IF NOT EXISTS sessions_status ON sessions(json_extract(data,'$.status'));
      CREATE INDEX IF NOT EXISTS sessions_visible_order ON sessions(COALESCE(json_extract(data,'$.archived'),0),json_extract(data,'$.updated') DESC,id DESC);
      CREATE INDEX IF NOT EXISTS sessions_order ON sessions(json_extract(data,'$.updated') DESC,id DESC);
      CREATE INDEX IF NOT EXISTS sessions_folder ON sessions(json_extract(data,'$.folderId'));
      CREATE INDEX IF NOT EXISTS sessions_project ON sessions(json_extract(data,'$.cwd'));`);
    this.migrateMinecraftLinks();
    this.migrateWorkbench();
    this.migrateIdentity();
    this.compactFreedSpace(existed);
  }

  /**
   * Minecraft links: identities as text (an inode can exceed what a JavaScript or SQLite number keeps exactly), the
   * source folder's own identity, a revision, and one link per source and target. The numeric columns stay for older
   * versions. A legacy identity that may already have lost precision is left empty, which asks for a new link.
   */
  private migrateMinecraftLinks() {
    const columns = new Set(this.db.prepare('PRAGMA table_info(mc_links)').all().map(row => String(row.name)));
    this.transaction(() => {
      for (const [name, type] of [['dev_id', 'TEXT'], ['ino_id', 'TEXT'], ['source_dev', 'TEXT'], ['source_ino', 'TEXT'], ['revision', 'INTEGER NOT NULL DEFAULT 1']] as const)
        if (!columns.has(name)) this.db.exec(`ALTER TABLE mc_links ADD COLUMN ${name} ${type}`);
      const exact = (column: string) => `CASE WHEN typeof(${column})='integer' AND ${column} BETWEEN 0 AND 9007199254740991 THEN CAST(${column} AS TEXT) ELSE '' END`;
      this.db.exec(`UPDATE mc_links SET dev_id=${exact('dev')},ino_id=${exact('ino')} WHERE dev_id IS NULL OR ino_id IS NULL`);
      // Two rows for one pair could only come from a race; the newest is kept.
      this.db.exec(`DELETE FROM mc_links WHERE rowid NOT IN (SELECT rowid FROM (SELECT rowid, row_number() OVER (PARTITION BY source_cwd,target_path ORDER BY updated DESC, rowid DESC) AS place FROM mc_links) WHERE place=1)`);
      this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS mc_links_pair ON mc_links(source_cwd,target_path);
        CREATE TABLE IF NOT EXISTS mc_selections (source_cwd TEXT PRIMARY KEY, link_id TEXT NOT NULL, updated INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS mc_cleanup (path TEXT PRIMARY KEY, requested INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, problem TEXT NOT NULL DEFAULT '');
        CREATE TABLE IF NOT EXISTS mc_evidence (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, created INTEGER NOT NULL, bytes INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS mc_evidence_session ON mc_evidence(session_id,created);
        CREATE TABLE IF NOT EXISTS mc_pins (project TEXT NOT NULL, operation TEXT NOT NULL, fingerprint TEXT NOT NULL, rule TEXT NOT NULL, title TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(project,operation,fingerprint));
        CREATE TABLE IF NOT EXISTS mc_receipts (id TEXT PRIMARY KEY, project TEXT NOT NULL, created INTEGER NOT NULL, state TEXT NOT NULL, bytes INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS mc_receipts_project ON mc_receipts(project,created);
        CREATE TABLE IF NOT EXISTS mc_release (project TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, updated INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(project,kind,key));`);
    });
  }

  /**
   * A store written before secure_delete can still hold text memory erasure scrubbed from a message: in
   * freed overflow pages and in the unused part of pages still in use. One VACUUM rewrites the file
   * without them, before anything else uses it, and secure_delete keeps it that way. A new store needs
   * none. If the VACUUM cannot run (no room for its copy), the next start tries again.
   */
  private compactFreedSpace(existed: boolean) {
    if (this.get<number>('secureDeleteCompacted', 0) >= 1) return;
    if (existed) {
      try { this.db.exec('VACUUM'); this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); }
      catch { return; }
    }
    this.set('secureDeleteCompacted', 1);
  }

  private migrateIdentity() {
    if (this.get<number>('pal.identityMigration', 0) >= 2) return;
    this.transaction(() => {
      const version = this.get<number>('pal.identityMigration', 0);
      if (version >= 2) return;
      const saved = this.get<Partial<Settings>>('settings', {});
      const rename = version < 1 && saved.assistantName === 'Cere';
      // After the first rebrand, the pre-PAL text could only have been chosen explicitly.
      const clearPersona = saved.personality === formerPalPersonality || (version < 1 && saved.personality === legacyDefaultPersonality);
      if (rename || clearPersona) {
        if (rename) saved.assistantName = defaultAssistantName;
        if (clearPersona) saved.personality = defaultPersonality;
        this.set('settings', saved);
        this.set('settingsRevision', String(BigInt(this.get('settingsRevision', '0')) + 1n));
      }
      this.set('pal.identityMigration', 2);
    });
  }
  /**
   * Workbench tables, added once and only ever extended. The migration is additive: no existing row is
   * rewritten and no content is copied, so it needs no data backup; the schema it started from is kept
   * in meta for inspection. Nothing here grants authority: new roots, grants and connections start empty.
   */
  private migrateWorkbench() {
    const current = Number(this.get<string | number>('workbenchSchema', 0));
    if (current > 1) throw new Error('This PAL state was written by a newer version (Workbench schema ' + current + ')');
    if (current === 1) return;
    this.transaction(() => {
      const before = this.db.prepare("SELECT type,name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name").all();
      this.db.prepare('INSERT OR IGNORE INTO meta VALUES (?,?)').run('schema-before-workbench', JSON.stringify({ at: Date.now(), objects: before }));
      this.db.exec(`CREATE TABLE IF NOT EXISTS workspace_roots (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS workspace_roots_session ON workspace_roots(session_id);
        CREATE TABLE IF NOT EXISTS workspace_policies (root_id TEXT NOT NULL, revision INTEGER NOT NULL, created INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(root_id, revision));
        CREATE TABLE IF NOT EXISTS change_sets (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS change_sets_session ON change_sets(session_id, created DESC);
        CREATE INDEX IF NOT EXISTS change_sets_status ON change_sets(status);
        CREATE TABLE IF NOT EXISTS change_operations (change_set_id TEXT NOT NULL, idx INTEGER NOT NULL, data TEXT NOT NULL, outcome TEXT, PRIMARY KEY(change_set_id, idx));
        CREATE TABLE IF NOT EXISTS artifacts (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, project TEXT NOT NULL DEFAULT '', updated INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS artifacts_session ON artifacts(session_id, updated DESC);
        CREATE INDEX IF NOT EXISTS artifacts_project ON artifacts(project, updated DESC);
        CREATE TABLE IF NOT EXISTS artifact_versions (id TEXT PRIMARY KEY, artifact_id TEXT NOT NULL, sha256 TEXT NOT NULL, created INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS artifact_versions_artifact ON artifact_versions(artifact_id, created);
        CREATE INDEX IF NOT EXISTS artifact_versions_sha ON artifact_versions(sha256);
        CREATE TABLE IF NOT EXISTS artifact_refs (id TEXT PRIMARY KEY, artifact_id TEXT NOT NULL, version_id TEXT, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL, created INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS artifact_refs_owner ON artifact_refs(owner_kind, owner_id);
        CREATE INDEX IF NOT EXISTS artifact_refs_artifact ON artifact_refs(artifact_id);
        CREATE TABLE IF NOT EXISTS artifact_derivations (id TEXT PRIMARY KEY, source_version_id TEXT NOT NULL, derived_version_id TEXT, kind TEXT NOT NULL, created INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS artifact_derivations_source ON artifact_derivations(source_version_id);
        CREATE INDEX IF NOT EXISTS artifact_derivations_derived ON artifact_derivations(derived_version_id);
        CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS operations_session ON operations(session_id, updated DESC);
        CREATE INDEX IF NOT EXISTS operations_state ON operations(state);
        CREATE TABLE IF NOT EXISTS operation_events (id INTEGER PRIMARY KEY, operation_id TEXT NOT NULL, time INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS operation_events_operation ON operation_events(operation_id, id);
        CREATE TABLE IF NOT EXISTS provider_connections (id TEXT PRIMARY KEY, kind TEXT NOT NULL, revision INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS usage_records (id TEXT PRIMARY KEY, session_id TEXT NOT NULL DEFAULT '', operation_id TEXT NOT NULL DEFAULT '', time INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS usage_records_session ON usage_records(session_id, time);
        CREATE INDEX IF NOT EXISTS usage_records_operation ON usage_records(operation_id);
        CREATE TABLE IF NOT EXISTS budget_reservations (id TEXT PRIMARY KEY, operation_id TEXT NOT NULL, state TEXT NOT NULL, created INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS budget_reservations_operation ON budget_reservations(operation_id);`);
      this.db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)').run('workbenchSchema', '1');
    });
  }
  get<T>(key: string, fallback: T): T {
    const row = this.volatile.prepare('SELECT value FROM meta WHERE key=?').get(key)||this.db.prepare('SELECT value FROM meta WHERE key=?').get(key);
    return row ? JSON.parse(row.value as string) : fallback;
  }
  set(key: string, value: unknown) {
    const stored = key === 'settings' ? withoutRetiredAvatarAppearance(value) : value;
    const temporary=this.volatile.prepare('SELECT id FROM sessions').all().some(row=>key.includes(String(row.id))||(stored as any)?.sessionId===row.id);
    (temporary?this.volatile:this.db).prepare('INSERT OR REPLACE INTO meta VALUES (?,?)').run(key, JSON.stringify(stored));
  }
  temporary(id:string): boolean { return !!this.volatile.prepare('SELECT 1 FROM sessions WHERE id=?').get(id); }
  sessionDatabase(id:string) { return this.temporary(id)?this.volatile:this.db; }
  discardTemporary(id:string) {
    if(!this.temporary(id))throw new Error('Only temporary conversations can be discarded here');
    this.volatile.prepare('DELETE FROM messages WHERE session_id=?').run(id);
    for(const row of this.volatile.prepare('SELECT key,value FROM meta').all())if(String(row.key).includes(id)||JSON.parse(String(row.value))?.sessionId===id)this.volatile.prepare('DELETE FROM meta WHERE key=?').run(String(row.key));
    this.volatile.prepare('DELETE FROM sessions WHERE id=?').run(id);this.sessionsRevision++;this.catalogRevision++;
  }
  /** Removes a saved session with its transcript, bookmarks and session-keyed records, atomically. */
  deleteSession(id: string) {
    if (this.temporary(id)) throw new Error('Discard temporary conversations instead');
    this.transaction(() => {
      this.db.prepare('DELETE FROM messages WHERE session_id=?').run(id);
      this.db.prepare('DELETE FROM message_bookmarks WHERE session_id=?').run(id);
      this.db.prepare('DELETE FROM mc_evidence WHERE session_id=?').run(id);
      for (const prefix of ['submission:','sendQueue:','sendQueueDispatch:','ollama:','api:','link:','workflow-run:','recalled:','recall-outcomes:','turn-plan:','temporal:','temporal-active:']) this.db.prepare('DELETE FROM meta WHERE key=?').run(prefix + id);
      if (!Number(this.db.prepare('DELETE FROM sessions WHERE id=?').run(id).changes)) throw new Error('Session no longer exists');
    });
    this.sessionsRevision++; this.catalogRevision++;
  }
  settings(): Settings {
    const raw = this.get<Omit<Partial<Settings>, 'avatar'> & { avatar?: Settings['avatar'] | 'cere' }>('settings', {});
    const saved = withoutRetiredAvatarAppearance(raw) as Partial<Settings>;
    // Rewrite the old public avatar id once it is read so subsequent clients and
    // snapshots see only the canonical catalog id.
    const identity = assistantIdentity(saved);
    if (typeof raw.avatar === 'string' && raw.avatar !== identity.avatar) this.set('settings', { ...saved, avatar: identity.avatar });
    return { ...structuredClone(defaultSettings), ...saved, ...identity,
      minecraft: { ...defaultSettings.minecraft, ...saved.minecraft },
      localServices: { ...defaultSettings.localServices, ...saved.localServices },
      telemetry: { ...defaultSettings.telemetry, ...saved.telemetry },
      ollama: { ...defaultSettings.ollama, host: process.env.PAL_MC_OLLAMA_HOST || process.env.PAL_OLLAMA_HOST || process.env.OLLAMA_HOST || defaultSettings.ollama.host, ...saved.ollama },
      webSearch: { ...defaultSettings.webSearch, ...saved.webSearch },
      compatible: { ...defaultSettings.compatible, ...saved.compatible },
      extensions: Array.isArray(saved.extensions) ? saved.extensions : [],
      customTools: Array.isArray(saved.customTools) ? saved.customTools : [],
      workbench: { ...defaultSettings.workbench, ...saved.workbench, imageConnections: Array.isArray(saved.workbench?.imageConnections) ? saved.workbench.imageConnections : [] },
      time: storedTimeSettings(saved.time),
      memory: { ...defaultSettings.memory, ...saved.memory } };
  }
  sessions(): Session[] { return [...this.db.prepare('SELECT data FROM sessions').all(),...this.volatile.prepare('SELECT data FROM sessions').all()].map(r => JSON.parse(r.data as string)).sort((a,b) => b.updated-a.updated); }
  sessionCount(): number { return Number(this.db.prepare('SELECT count(*) AS n FROM sessions').get()!.n)+Number(this.volatile.prepare('SELECT count(*) AS n FROM sessions').get()!.n); }
  snapshotSessions(selected: string[] = []): Session[] {
    const ids=[...new Set(selected.filter(Boolean))].sort().slice(0,10),key=JSON.stringify(ids);
    if(this.snapshotCache?.revision===this.sessionsRevision&&this.snapshotCache.selected===key)return this.snapshotCache.rows;
    const rows=[...this.db.prepare("SELECT data FROM sessions WHERE COALESCE(json_extract(data,'$.archived'),0)=0 ORDER BY json_extract(data,'$.updated') DESC,id DESC LIMIT 200").all(),
      ...this.db.prepare("SELECT data FROM sessions WHERE json_extract(data,'$.status') IN ('starting','working','waiting','stopping')").all(),
      ...ids.flatMap(id=>{const row=this.db.prepare('SELECT data FROM sessions WHERE id=?').get(id);return row?[row]:[];}),
      ...this.volatile.prepare('SELECT data FROM sessions').all()];
    const unique=new Map(rows.map(r=>{const s=JSON.parse(String(r.data)) as Session;return[s.id,s]})),full=new Set(ids);
    const result=[...unique.values()].sort((a,b)=>b.updated-a.updated||b.id.localeCompare(a.id)).map(s=>snapshotRow(s,full.has(s.id)));
    this.snapshotCache={revision:this.sessionsRevision,selected:key,rows:result};return result;
  }
  sessionPage(p: any = {}): { sessions: Session[]; next?: {updated:number;id:string;revision:number}; total: number } {
    const limit = p.limit === undefined ? 100 : p.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('Session page size must be 1–200');
    const where: string[] = [], values: (string|number)[] = [];
    if(p.unread!==undefined&&typeof p.unread!=='boolean')throw new Error('Invalid unread filter');
    if(p.unread)where.push("json_extract(data,'$.unread')=1");
    if (p.archived !== undefined && typeof p.archived !== 'boolean') throw new Error('Invalid archive filter');
    where.push("COALESCE(json_extract(data,'$.archived'),0)=?"); values.push(p.archived === true ? 1 : 0);
    if (p.pinned !== undefined) { if (typeof p.pinned !== 'boolean') throw new Error('Invalid pin filter'); where.push("COALESCE(json_extract(data,'$.pinned'),0)=?"); values.push(p.pinned ? 1 : 0); }
    for (const [key,expr] of [['provider',"json_extract(data,'$.provider')"],['folderId',"COALESCE(json_extract(data,'$.folderId'),'')"],['cwd',"json_extract(data,'$.cwd')"]]) if (key in p) {
      if (p[key] !== null && typeof p[key] !== 'string') throw new Error('Invalid session filter');
      where.push(expr+'=?'); values.push(p[key] || '');
    }
    if (p.filter) {
      if (typeof p.filter !== 'string' || p.filter.length > 1000) throw new Error('Invalid search');
      where.push("instr(lower(json_extract(data,'$.title')||' '||json_extract(data,'$.cwd')||' '||json_extract(data,'$.provider')),lower(?))>0"); values.push(p.filter);
    }
    const countSql='SELECT count(*) AS n FROM sessions WHERE '+where.join(' AND ');
    const total = Number(this.db.prepare(countSql).get(...values)!.n)+Number(this.volatile.prepare(countSql).get(...values)!.n);
    if (p.before) {
      if(p.before.revision!==undefined&&p.before.revision!==this.sessionsRevision)throw Object.assign(new Error('Conversation order changed. Reload the list.'),{code:'REVISION_CONFLICT'});
      if (!Number.isFinite(p.before.updated) || typeof p.before.id !== 'string') throw new Error('Invalid session cursor');
      where.push("(json_extract(data,'$.updated')<? OR (json_extract(data,'$.updated')=? AND id<?))");
      values.push(p.before.updated,p.before.updated,p.before.id);
    }
    const sql="SELECT data FROM sessions WHERE "+where.join(' AND ')+" ORDER BY json_extract(data,'$.updated') DESC,id DESC LIMIT ?";
    const rows = [...this.db.prepare(sql).all(...values,limit+1),...this.volatile.prepare(sql).all(...values,limit+1)].map(r=>JSON.parse(String(r.data)) as Session).sort((a,b)=>b.updated-a.updated||b.id.localeCompare(a.id));
    const sessions = rows.slice(0,limit).map(session => {
      const summary = snapshotRow(session,false);
      if (p.previews !== true) return summary;
      // A bounded preview of the last user turn. Never surface drafts, tool output or attachments.
      const row = this.sessionDatabase(session.id).prepare(`SELECT substr(json_extract(data,'$.text'),1,180) AS preview
        FROM messages WHERE session_id=? AND json_extract(data,'$.role')='user'
        AND COALESCE(json_extract(data,'$.kind'),'') NOT IN ('delegation','continuation') ORDER BY rowid DESC LIMIT 1`).get(session.id);
      return {...summary, preview:String(row?.preview || '').replace(/\s+/g,' ')};
    }), last = sessions.at(-1);
    return {sessions,total,...(rows.length>limit && last ? {next:{updated:last.updated,id:last.id,revision:this.sessionsRevision}} : {})};
  }
  folders(): SessionFolder[] { return this.db.prepare('SELECT data FROM session_folders ORDER BY lower(json_extract(data,\'$.name\')),id').all().map(r=>JSON.parse(String(r.data))); }
  saveFolder(folder: SessionFolder) { this.db.prepare('INSERT INTO session_folders VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(folder.id,JSON.stringify(folder)); }
  transaction<T>(work:()=>T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result=work();this.db.exec('COMMIT');return result; }
    catch(error) {this.db.exec('ROLLBACK');throw error;}
  }
  findSession(id: string): Session | undefined {
    const row = this.sessionDatabase(id).prepare('SELECT data FROM sessions WHERE id=?').get(id);
    return row ? JSON.parse(row.data as string) : undefined;
  }
  session(id: string): Session {
    const session = this.findSession(id);
    if (!session) throw new Error('Session no longer exists');
    return session;
  }
  saveSession(s: Session) {
    this.sessionsRevision++;
    const db=s.temporary?this.volatile:this.db;
    const row = db.prepare('SELECT data FROM sessions WHERE id=?').get(s.id);
    const previous: Session | undefined = row ? JSON.parse(row.data as string) : undefined;
    const catalog=(value:Session)=>JSON.stringify([value.title,value.cwd,value.folderId,value.pinned,value.archived,value.unread]);
    if(!previous||catalog(previous)!==catalog(s))this.catalogRevision++;
    s.revision = String(BigInt(previous?.revision || '0') + 1n);
    s.draftRevision = String(BigInt(previous?.draftRevision || '0') + (previous && (previous.draft !== s.draft || JSON.stringify(previous.draftAttachments||[])!==JSON.stringify(s.draftAttachments||[])) ? 1n : 0n));
    const config = (v: Session) => JSON.stringify([v.title,v.model,v.effort,v.ollama,v.api,v.mode,v.remote,v.connectionId,v.timeZone]);
    s.configRevision = String(BigInt(previous?.configRevision || '0') + (previous && config(previous) !== config(s) ? 1n : 0n));
    db.prepare('INSERT INTO sessions(id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(s.id, JSON.stringify(s));
  }
  messages(id: string): Message[] { return this.sessionDatabase(id).prepare('SELECT data FROM messages WHERE session_id=? ORDER BY rowid').all(id).map(r => JSON.parse(r.data as string)); }
  messageById(id: string): Message | undefined { const row=this.volatile.prepare('SELECT data FROM messages WHERE id=?').get(id)||this.db.prepare('SELECT data FROM messages WHERE id=?').get(id);return row?JSON.parse(row.data as string):undefined; }
  searchMessages(query: string, cwd?:string, limit=50, bookmarks=false) {
    if (typeof query!=='string'||query.length>500||(!query.trim()&&!bookmarks)) throw new Error('Enter a search of 1–500 characters');
    if (!Number.isInteger(limit)||limit<1||limit>100) throw new Error('Invalid search limit');
    const rows=this.db.prepare(`SELECT m.data,s.data AS session FROM messages m JOIN sessions s ON s.id=m.session_id
      ${bookmarks?'JOIN message_bookmarks b ON b.message_id=m.id':''}
      WHERE instr(lower(json_extract(m.data,'$.text')),lower(?))>0 AND (? IS NULL OR json_extract(s.data,'$.cwd')=?)
      ORDER BY m.rowid DESC LIMIT ?`).all(query.trim(),cwd??null,cwd??null,limit);
    return rows.map(r=>{const m=JSON.parse(String(r.data)),s=JSON.parse(String(r.session));const index=m.text.toLowerCase().indexOf(query.trim().toLowerCase());return {id:m.id,sessionId:m.sessionId,title:s.title,cwd:s.cwd,time:m.time,text:m.text.slice(Math.max(0,index-100),Math.max(0,index-100)+500)};});
  }
  bookmarks(): {messageId:string;sessionId:string}[] { return this.db.prepare('SELECT message_id AS messageId,session_id AS sessionId FROM message_bookmarks ORDER BY created DESC LIMIT 500').all() as any; }
  /** Newest-first rows before an insertion cursor; callers bound the page by bytes. */
  messageRows(id: string, before: number | null, limit: number): { cursor: number; data: string }[] {
    return this.sessionDatabase(id).prepare('SELECT rowid AS cursor,data FROM messages WHERE session_id=? AND (? IS NULL OR rowid<?) ORDER BY rowid DESC LIMIT ?').all(id, before, before, limit) as any;
  }
  message(m: Message) {
    m.revision = String(BigInt(this.messageById(m.id)?.revision || '0') + 1n);
    m.turnId ||= this.session(m.sessionId).turnId;
    this.sessionDatabase(m.sessionId).prepare('INSERT INTO messages VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(m.id, m.sessionId, JSON.stringify(m));
  }
  activity(data: unknown) {
    if((data as any)?.sessionId&&this.temporary((data as any).sessionId))return;
    this.db.prepare('INSERT INTO activity(time,data) VALUES (?,?)').run(Date.now(), JSON.stringify(data));
    this.db.exec('DELETE FROM activity WHERE id NOT IN (SELECT id FROM activity ORDER BY id DESC LIMIT 500)');
  }
  activities() { return this.db.prepare('SELECT time,data FROM activity ORDER BY id DESC LIMIT 100').all().map(r => ({time:r.time, ...JSON.parse(r.data as string)})); }
  timers(): any[] { return this.db.prepare('SELECT data FROM timers').all().map(r => JSON.parse(r.data as string)); }
  timer(t: any) { this.db.prepare('INSERT OR REPLACE INTO timers VALUES (?,?)').run(t.id, JSON.stringify(t)); }
  /** True only for the caller whose DELETE actually claimed the timer. */
  removeTimer(id: string): boolean { return Number(this.db.prepare('DELETE FROM timers WHERE id=?').run(id).changes) > 0; }
  close() { this.db.close();this.volatile.close(); }
}
