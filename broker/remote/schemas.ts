import { catalogOperations } from '../api-providers.ts';
import { providerIds } from '../provider-catalog.ts';
import { z } from 'zod';
import { huggingFaceTasks } from '../provider-inference/contracts.ts';
import { timeDefinitions } from '../temporal-context.ts';
import { ownerOperations, ownerFeatures } from './owner-schemas.ts';

export const uuid=z.uuid(), revision=z.string().regex(/^(0|[1-9][0-9]{0,18})$/), hash=z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const routeRevision=z.string().max(200).regex(/^[A-Za-z0-9:_-]*$/);
const options=z.record(z.string().max(64),z.union([z.string().max(2048),z.number(),z.boolean(),z.array(z.string().max(512)).max(64)]));
const str=z.string().max(4096),sessionId=uuid,projectId=uuid,provider=z.enum(providerIds),empty=z.strictObject({});
const absPath=z.string().min(1).max(4096).startsWith('/');
const ref=z.string().min(1).max(200).regex(/^[A-Za-z0-9._:-]+$/);
const memoryRevision=z.string().regex(/^(0|[1-9][0-9]{0,15})$/).refine(value=>BigInt(value)<=BigInt(Number.MAX_SAFE_INTEGER),'Memory revision exceeds exact integer range');
export const helloSchema=z.strictObject({v:z.literal(1),type:z.literal('hello'),protocolMin:z.number().int().min(0),protocolMax:z.number().int().min(0),desktopId:uuid,deviceId:uuid,keyVersion:z.literal(1),clientNonce:hash,appVersion:z.string().max(32)});
export const pairResponseSchema=z.strictObject({v:z.literal(1),type:z.literal('pair.response'),response:z.string().min(16).max(2100)});
export const requestSchema=z.strictObject({v:z.literal(1),type:z.literal('request'),id:uuid,method:z.string().max(64),params:z.record(z.string(),z.unknown()),commandId:uuid.optional(),proof:z.strictObject({challengeId:uuid,signature:z.string().max(100)}).optional()});

export const methods:Record<string,z.ZodType>={
  'sync.open':z.strictObject({resumeCursor:str.optional(),selectedSessionId:sessionId.optional()}),'sync.ack':z.strictObject({cursor:str}),
  'sessions.list':z.strictObject({filter:z.string().max(200).optional(),offset:z.number().int().min(0).default(0),withIds:z.boolean().default(false)}),'sessions.get':z.strictObject({sessionId}),
  'sessions.batch':z.strictObject({sessionIds:z.array(sessionId).min(1).max(50)}),
  'projects.list':empty,'sessions.create':z.strictObject({provider,providerOptions:options.optional(),projectId:projectId.optional(),cwd:absPath.optional(),title:z.string().max(100).optional(),model:z.string().max(512).optional(),effort:z.string().max(32).optional(),tools:z.boolean().default(false),
    capabilities:z.strictObject({files:z.boolean().optional(),images:z.boolean().optional(),analysis:z.boolean().optional(),host:z.boolean().optional()}).optional(),connectionId:z.string().min(1).max(200).optional()}).refine(p=>!!p.projectId!==!!p.cwd,'Choose a project or a folder'),
  'sessions.messages':z.strictObject({sessionId,before:str.optional(),limit:z.number().int().min(1).max(100).default(100)}),
  'sessions.messagePart':z.strictObject({sessionId,messageId:z.string().min(1).max(256),revision,part:z.number().int().min(0).max(100000)}),
  'sessions.handoffPreview':z.strictObject({sessionId}),
  'sessions.handoffCreate':z.strictObject({sourceSessionId:sessionId,sourceDigest:hash,draft:z.string().min(1).max(100000),provider,projectId,model:z.string().max(512).optional(),effort:z.string().max(32).optional(),tools:z.boolean().default(false)}),
  'sessions.history':z.strictObject({projectId,provider:z.enum(['codex','claude','antigravity']).default('codex')}),
  'sessions.import':z.strictObject({historyId:uuid,externalWriterStopped:z.literal(true)}),
  'sessions.send':z.strictObject({sessionId,originalFiles:z.array(uuid).max(4).optional(),text:z.string().min(1).max(100000),attachments:z.array(uuid).max(4).default([]),desktopAttachments:z.array(z.strictObject({id:uuid,sha256:z.string().regex(/^[a-f0-9]{64}$/)})).max(8).optional(),webSearch:z.boolean().default(false),expectedDraftRevision:revision,expectedConfigRevision:revision,expectedRouteRevision:routeRevision.optional(),workbenchAcknowledged:z.array(z.enum(['files','images','analysis'])).max(3).optional(),
    references:z.array(z.record(z.string(),z.unknown()).refine(value=>JSON.stringify(value).length<=4000,'Reference too large')).max(20).optional(),
    clientContext:z.strictObject({timeZone:z.string().min(1).max(128),locale:z.string().min(1).max(64).optional()}).optional()}),
  'sessions.stop':z.strictObject({sessionId}),'sessions.disconnect':z.strictObject({sessionId}),'sessions.read':z.strictObject({sessionId}),
  'sessions.rename':z.strictObject({sessionId,title:z.string().min(1).max(100),expectedRevision:revision}),
  'sessions.organize':z.strictObject({sessionId,expectedRevision:revision,pinned:z.boolean().optional(),archived:z.boolean().optional()}).refine(p=>p.pinned!==undefined||p.archived!==undefined,'Choose a session organization change'),
  'drafts.get':z.strictObject({sessionId}),'drafts.put':z.strictObject({sessionId,text:z.string().max(100000),expectedRevision:revision,desktopAttachmentIds:z.array(uuid).max(8).optional()}),
  'drafts.attachmentPreview':z.strictObject({sessionId,attachmentId:uuid}),
  'messages.bookmark':z.strictObject({sessionId,messageId:z.string().min(1).max(200),bookmarked:z.boolean()}),
  'messages.bookmarks':z.strictObject({sessionId:sessionId.optional(),limit:z.number().int().min(1).max(50).default(50)}),
  'sessions.behavior':z.strictObject({sessionId}),
  'time.now':z.strictObject({sessionId,timeZone:z.string().min(1).max(128).optional()}),
  'time.elapsed':z.strictObject({sessionId,anchor:z.enum(timeDefinitions[1].schema.anchor.enum as [string,...string[]]),messageId:z.string().min(1).max(200).optional()}).refine(p=>(p.anchor==='message')===(p.messageId!==undefined),'messageId applies only to the message anchor'),
  'sessions.timeZone':z.strictObject({sessionId,timeZone:z.string().min(1).max(128).nullable(),expectedConfigRevision:revision}),
  'workflows.status':z.strictObject({sessionId,limit:z.number().int().min(1).max(20).default(10)}),
  'sessions.focusTerminal':z.strictObject({sessionId}),
  'desktop.workspace':z.strictObject({projectId}),
  'memory.health':z.strictObject({sessionId}),
  // Minecraft Workspace read-only inspection (minecraft.v1): scoped to granted projects for limited/observer phones.
  'mc.status':empty,
  'mc.detect':z.strictObject({sessionId:sessionId.optional(),projectId:projectId.optional(),path:absPath.optional()}).refine(p=>!!p.sessionId||!!p.projectId||!!p.path,'Choose a session, project, or path to inspect'),
  'mc.links.list':z.strictObject({sessionId:sessionId.optional(),projectId:projectId.optional(),sourceCwd:absPath.optional()}),
  'mc.catalog':empty,
  'mc.links.defaults':z.strictObject({sessionId:sessionId.optional()}),
  'mc.run':z.strictObject({sessionId:sessionId.optional(),projectId:projectId.optional(),name:z.string().regex(/^mc_[a-z_]{2,60}$/),args:z.record(z.string().max(64),z.unknown()).refine(value=>JSON.stringify(value).length<=16000,'Arguments too large').optional(),requestId:uuid}).refine(p=>!!p.sessionId||!!p.projectId,'Choose a session or project'),
  'mc.page':z.strictObject({sessionId:sessionId.optional(),projectId:projectId.optional(),reportId:z.string().regex(/^mcr-[0-9a-f]{24}$/),field:z.string().min(1).max(200),offset:z.number().int().min(0).max(1_000_000).optional()}).refine(p=>!!p.sessionId||!!p.projectId,'Choose a session or project'),
  'mc.pin':z.strictObject({sessionId:sessionId.optional(),projectId:projectId.optional(),reportId:z.string().regex(/^mcr-[0-9a-f]{24}$/),fingerprint:z.string().regex(/^[0-9a-f]{24}$/),pinned:z.boolean()}).refine(p=>!!p.sessionId||!!p.projectId,'Choose a session or project'),
  'mc.cancel':z.strictObject({requestId:uuid}),
  'mc.evidence.attach':z.strictObject({sessionId,reportId:z.string().regex(/^mcr-[0-9a-f]{24}$/),findings:z.array(z.string().regex(/^[0-9a-f]{24}$/)).min(1).max(400).optional()}),
  'mc.parity':z.strictObject({sessionId:sessionId.optional(),projectId:projectId.optional(),modRoot:absPath.optional(),linkId:ref.optional(),packRoot:absPath.optional(),modId:z.string().min(1).max(128).optional(),testedSha256:z.string().regex(/^[a-f0-9]{64}$/i).optional()}).refine(p=>!!p.sessionId||!!p.projectId||!!p.modRoot,'Choose a session, project, or mod folder'),
  'mc.resolveResource':z.strictObject({sessionId:sessionId.optional(),projectId:projectId.optional(),targetRoot:absPath.optional(),linkId:ref.optional(),resourceId:z.string().min(1).max(512),domain:z.enum(['assets','data']).optional(),modRoot:absPath.optional()}).refine(p=>!!p.sessionId||!!p.projectId||!!p.targetRoot||!!p.linkId,'Choose a session, project, link, or target root'),

  'providers.models':z.strictObject({provider,operation:z.enum([...catalogOperations,'inference']).optional(),task:z.enum(huggingFaceTasks).optional(),connectionId:uuid.optional(),sessionId:sessionId.optional(),listing:z.boolean().optional()})
    .refine(p=>(p.operation==='inference')===(p.task!==undefined)&&(p.operation!=='inference'||p.listing===true),'A task is listed for inference'),
  'sessions.configure':z.strictObject({sessionId,connectionId:uuid.optional(),destinationReviewed:z.boolean().optional(),providerOptions:options.optional(),model:z.string().max(512),effort:z.string().max(32).optional(),tools:z.boolean().optional(),expectedConfigRevision:revision,expectedRouteRevision:routeRevision.optional()}),
  'approvals.list':empty,'approvals.get':z.strictObject({approvalId:uuid}),
  'approvals.answer':z.strictObject({approvalId:uuid,revision,digest:hash,choice:z.enum(['allow','deny','answer','cancel']),answers:z.record(z.string().max(150),z.strictObject({answers:z.array(z.string().max(100000)).max(32)})).default({}),imageDigest:hash.optional()}),
  'approvals.preview':z.strictObject({approvalId:uuid,revision,digest:hash}),
  'attachments.begin':z.strictObject({sessionId,size:z.number().int().min(1).max(10*1024*1024),mime:z.enum(['image/png','image/jpeg','image/webp']),sha256:hash}),
  'attachments.status':z.strictObject({attachmentId:uuid}),
  'attachments.commit':z.strictObject({attachmentId:uuid}),
  'attachments.abort':z.strictObject({attachmentId:uuid}),
  'attachments.read':z.strictObject({readId:uuid,offset:z.number().int().min(0),length:z.number().int().min(1).max(256*1024)}),
  'commands.challenge':z.strictObject({method:z.string().max(64),paramsDigest:hash,commandId:uuid}),
  'commands.status':z.strictObject({commandId:uuid}),'activity.list':z.strictObject({sessionId,limit:z.number().int().min(1).max(100).default(100)}),
  'activity.page':z.strictObject({sessionId,before:z.string().min(1).max(256).optional(),limit:z.number().int().min(1).max(100).default(100)}),
  'permissions.get':empty,'permissions.pause':empty,
  'permissions.reduce':z.strictObject({expectedScopeVersion:revision,caps:z.array(z.string().max(64)).max(32).optional(),categories:z.array(z.string().max(64)).max(32).optional(),scriptIds:z.array(z.string().max(200)).max(100).optional(),projectIds:z.array(uuid).max(32).optional(),ollamaHosts:z.array(z.string().max(4096)).max(32).optional(),expiresAt:z.number().int().positive().optional()}),'devices.self':empty,'devices.selfRevoke':empty,
  'wake.status':empty,'wake.register':z.strictObject({endpoint:z.string().min(1).max(1000),key:z.string().regex(/^[A-Za-z0-9_-]{87}$/),auth:z.string().regex(/^[A-Za-z0-9_-]{22}$/)}),'wake.clear':empty,
  'desktop.status':z.strictObject({projectId}),'desktop.apps':z.strictObject({projectId}),'desktop.windows':z.strictObject({projectId}),
  'desktop.execute':z.strictObject({projectId,action:z.string().max(64),args:z.record(z.string(),z.unknown()),definitionDigest:hash.optional()}),
  'timers.cancel':z.strictObject({projectId,timerId:uuid}),
  'captures.start':z.strictObject({projectId,edit:z.boolean().default(false)}),'captures.status':z.strictObject({captureId:uuid}),
  'captures.preview':z.strictObject({captureId:uuid}),'captures.discard':z.strictObject({captureId:uuid}),
  'captures.attach':z.strictObject({captureId:uuid,sessionId,imageDigest:hash}),
  'settings.get':empty,'settings.patch':z.strictObject({expectedRevision:revision,personality:z.string().max(8000).optional(),defaultModel:z.string().max(512).optional(),searchProvider:z.enum(['auto','duckduckgo','brave','mojeek','searxng']).optional()}),
  'memory.list':z.strictObject({sessionId,kind:z.enum(['saved','conversation','assertions','episodes','entities']).default('saved'),offset:z.number().int().min(0).default(0),filter:z.string().max(1000).default('')}),
  'memory.retrieve':z.strictObject({sessionId,query:z.string().min(1).max(1000)}),
  'memory.save':z.strictObject({sessionId,text:z.string().min(1).max(4000),id:uuid.optional(),expectedRevision:memoryRevision.optional()}).refine(p=>!p.id||p.expectedRevision!==undefined,'Editing memory requires its reviewed revision'),
  'memory.inspect':z.strictObject({sessionId,id:uuid}),
  'memory.forgetPreview':z.strictObject({sessionId,id:uuid.optional()}),
  'memory.forget':z.strictObject({sessionId,id:uuid,selection:z.string().regex(/^[0-9a-f]{64}$/),expectedRevision:memoryRevision}),
  'memory.clear':z.strictObject({sessionId,confirmProjectId:projectId,selection:z.string().regex(/^[0-9a-f]{64}$/),expectedRevision:memoryRevision}),
  'memory.erasureStatus':z.strictObject({sessionId,jobId:uuid}),
  'memory.timeline':z.strictObject({sessionId,id:uuid}),
  'memory.correct':z.strictObject({sessionId,id:uuid,expectedRevision:memoryRevision,statement:z.string().min(1).max(2000),change:z.strictObject({
    objectName:z.string().min(1).max(200).optional(),value:z.union([z.string().max(2000),z.number().finite(),z.boolean()]).optional(),polarity:z.enum(['positive','negative']).optional(),
    validMode:z.enum(['bounded','known_current','atemporal','unknown']).optional(),validFromUs:z.number().int().nullable().optional(),validToUs:z.number().int().nullable().optional()}).refine(c=>Object.keys(c).length>0,'Choose what to correct')}),
  'memory.resolveConflict':z.strictObject({sessionId,id:uuid,expectedRevision:memoryRevision,statement:z.string().min(1).max(2000)}),
  'memory.identity':z.strictObject({sessionId,leftId:uuid,rightId:uuid,decision:z.enum(['same','not_same','possible']),statement:z.string().min(1).max(2000)}),
  'memory.identities':z.strictObject({sessionId}),
  'memory.identityUndo':z.strictObject({sessionId,id:uuid,expectedRevision:memoryRevision}),
  'memory.freezeEpisode':z.strictObject({sessionId,id:uuid}),
};
for(const [name,entry] of Object.entries(ownerOperations)){if(methods[name])throw new Error('Duplicate mobile operation '+name);methods[name]=entry.schema;}

export const protocolFeatures=['activity.page','sessions.batch','search.ids','message.sources','citations.display','agent.refs','captures','drafts.desktopAttachments','messages.bookmarks','workflows.status','sessions.behavior','desktop.workspace','memory.health','sessions.focusTerminal','history.claude','sessions.toolsState','sessions.routeRevision','models.listing','models.uses','workbench.takeover','time.context.v1','wake.v1',...ownerFeatures] as const;
export const mutations=new Set(['wake.register','wake.clear','sessions.timeZone','sessions.focusTerminal','messages.bookmark','captures.start','captures.discard','captures.attach','memory.correct','memory.resolveConflict','memory.identity','memory.identityUndo','memory.freezeEpisode','sessions.create','sessions.send','sessions.stop','sessions.disconnect','sessions.read','sessions.rename','sessions.organize','drafts.put','sessions.configure','sessions.handoffCreate','sessions.import','approvals.answer','permissions.pause','permissions.reduce','devices.selfRevoke','desktop.execute','timers.cancel','settings.patch','memory.save','memory.forget','memory.clear','attachments.begin','attachments.commit','attachments.abort','mc.evidence.attach','mc.pin']);
for(const [name,entry] of Object.entries(ownerOperations))if(entry.kind==='mutation'||entry.kind==='signed')mutations.add(name);
const defensive=new Set(['wake.register','wake.clear','sessions.timeZone','messages.bookmark','captures.discard','sessions.stop','sessions.disconnect','sessions.read','sessions.rename','sessions.organize','drafts.put','permissions.pause','permissions.reduce','devices.selfRevoke','attachments.abort','mc.evidence.attach','mc.pin']);
for(const [name,entry] of Object.entries(ownerOperations))if(entry.kind==='mutation')defensive.add(name);
export function needsProof(method:string,params:any) { return mutations.has(method) && !defensive.has(method) && !(method==='approvals.answer'&&['deny','cancel'].includes(params.choice)); }
type Role='observer'|'limited'|'owner';

function legacyPermission(method:string) {
  return method==='attachments.read'||method==='captures.preview'?'capture.preview':method==='captures.attach'||method.startsWith('attachments.')?'attachments.write':method==='approvals.preview'?'capture.preview':method.startsWith('captures.')?'desktop.control':method.startsWith('approvals.')?'approvals.answer':method.startsWith('mc.')?'chat.read':method.startsWith('desktop.')||method.startsWith('timers.')||method==='sessions.focusTerminal'?'desktop.control':['memory.save','memory.forget','memory.clear','memory.forgetPreview','memory.correct','memory.resolveConflict','memory.identity','memory.identityUndo','memory.freezeEpisode'].includes(method)?'memory.write':method.startsWith('memory.')?'memory.read':method==='settings.patch'?'settings.write':method==='sessions.history'?'providers.execute':['sessions.create','sessions.send','sessions.configure','sessions.timeZone','sessions.rename','sessions.organize','sessions.disconnect','sessions.handoffCreate','sessions.import','drafts.put','messages.bookmark'].includes(method)?'chat.write':'chat.read';
}
const anyPhone=new Set(['wake.status','wake.register','wake.clear','devices.self','devices.selfRevoke','devices.setSelfRole','permissions.pause','permissions.reduce','commands.status','commands.challenge','client.features','mc.status']);
const observerMutations=new Set(['wake.register','wake.clear','sessions.stop','sessions.read','approvals.answer','permissions.pause','permissions.reduce','devices.selfRevoke','devices.setSelfRole']);
/** Added after minecraft.v1; an older phone or desktop does not offer them. */
const analysisMethods=new Set(['mc.catalog','mc.links.defaults','mc.run','mc.page','mc.cancel','mc.evidence.attach','mc.pin']);
export type OperationDescriptor={permission:string;roles:readonly Role[];kind:'read'|'mutation'|'signed'|'stream';feature?:string;sensitive?:string[]};

export const operationDescriptors:Record<string,OperationDescriptor>=Object.fromEntries(Object.keys(methods).map(method=>{
  const owner=ownerOperations[method];
  if(owner)return [method,{permission:'any',roles:method==='client.features'||method==='devices.setSelfRole'?['observer','limited','owner'] as const:['owner'] as const,kind:owner.kind,feature:owner.feature,...(owner.sensitive?{sensitive:owner.sensitive}:{})}];
  const kind=!mutations.has(method)?'read':needsProof(method,{})?'signed':'mutation';
  const roles=!mutations.has(method)||observerMutations.has(method)?['observer','limited','owner'] as const:['limited','owner'] as const;
  return [method,{permission:anyPhone.has(method)?'any':legacyPermission(method),roles,kind,...(method.startsWith('mc.')?{feature:analysisMethods.has(method)?'minecraft.analysis.v1':'minecraft.v1'}:{})}];
}));
export function operationAllowed(method:string,caps:string[],role:Role='limited',features?:ReadonlySet<string>) {
  const descriptor=operationDescriptors[method];
  return !!descriptor&&(!features||!descriptor.feature||anyPhone.has(method)||features.has(descriptor.feature))&&descriptor.roles.includes(role)&&(descriptor.permission==='any'||caps.includes(descriptor.permission));
}
export function availableOperations(caps:string[],role:Role='limited',features?:ReadonlySet<string>) {
  return Object.keys(methods).filter(method=>operationAllowed(method,caps,role,features));
}
export function permissionLabel(method:string) {
  const descriptor=operationDescriptors[method];if(!descriptor)return '';
  if(descriptor.roles.length===1&&descriptor.roles[0]==='owner')return 'owner phone';
  return descriptor.permission==='any'?'any paired phone':descriptor.permission;
}
export function kindLabel(method:string) {
  const descriptor=operationDescriptors[method];
  return descriptor?.kind==='stream'?'stream (control lease)':!mutations.has(method)?'read':needsProof(method,method==='approvals.answer'?{choice:'allow'}:{})?'signed mutation':'mutation (no proof)';
}
