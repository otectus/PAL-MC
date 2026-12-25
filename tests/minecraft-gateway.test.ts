/** Minecraft over a phone connection: size, scope, paging, revocation and edits by field (PAL-005, 026, 041, 052, 053, 061). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpathSync, renameSync } from 'node:fs';
import { MobileGateway } from '../broker/remote/server.ts';
import { minecraftFixture, forgeJar, forgeProject, instance, jar, modsToml, put } from './fixtures/minecraft-project.ts';
import { pairPhone } from './fixtures/phone.ts';

async function setup(t: any, options: Omit<Parameters<typeof pairPhone>[1], 'projects'> & { layers?: number }) {
  const f = minecraftFixture(t), gateway = new MobileGateway(f.core); t.after(() => gateway.close());
  forgeProject(f.at('mod')); forgeJar(f.at('mod/build/libs/example-1.0.0.jar'), 'example'); forgeProject(f.at('other'), 'other');
  put(f.at('pack'), { 'minecraftinstance.json': instance('Pack', '1.20.1', 'forge-47.3.0'), 'mods/.keep': '' }); forgeJar(f.at('pack/mods/example-1.0.0.jar'), 'example');
  for (let i = 0; i < (options.layers || 0); i++) jar(f.at(`pack/mods/filler-${i}.jar`), { 'META-INF/mods.toml': modsToml(`filler${i}`), 'data/minecraft/tags/items/planks.json': { values: Array.from({ length: 400 }, (_, n) => `filler${i}:a_rather_long_block_name_for_a_plank_number_${n}`) } });
  const mod = realpathSync(f.at('mod')), pack = realpathSync(f.at('pack')), other = realpathSync(f.at('other'));
  const link = await f.core.minecraft.addLink({ sourceCwd: mod, targetPath: pack, policy: { remote: false, cloud: false } });
  const phone = await pairPhone(gateway, { ...options, projects: [mod] }); t.after(() => phone.ws.close());
  return { ...f, gateway, phone, mod, pack, other, link };
}
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
const uuid = randomUUID, sign = () => ({ commandId: randomUUID(), signAction: true });

test('PAL-052: a report larger than a frame arrives as a view and pages, and the connection stays up', async t => {
  const f = await setup(t, { role: 'owner', layers: 40 }), projectId = (await f.phone.req('projects.list')).result.find((row: any) => row.path === f.mod)?.id;
  const where = projectId ? { projectId } : { sessionId: f.session(f.mod).id };
  const run = await f.phone.req('mc.run', { ...where, name: 'mc_resolve_resource', args: { resourceId: '#minecraft:items/planks', linkId: f.link.id }, requestId: uuid() });
  assert.ok(run.result, JSON.stringify(run.error)); assert.ok(JSON.stringify(run).length < 400 * 1024);
  const cut = run.result.omissions.find((item: any) => item.field === 'mergedTagValues'); assert.ok(cut, JSON.stringify(run.result.omissions));
  const seen = new Set<string>(); let offset = 0, pages = 0;
  for (;;) {
    const page = await f.phone.req('mc.page', { ...where, reportId: run.result.reportId, field: 'mergedTagValues', offset }); assert.ok(page.result, JSON.stringify(page.error));
    for (const item of page.result.items) seen.add(typeof item === 'string' ? item : JSON.stringify(item)); pages++;
    if (page.result.nextOffset === null || page.result.nextOffset === undefined) break; offset = page.result.nextOffset;
  }
  assert.equal(seen.size, 16_000); assert.ok(pages > 1);
  // Even an answer nothing shortened costs only its own request.
  (f.core.minecraft as any).catalog = () => 'x'.repeat(2 * 1024 * 1024);
  assert.equal((await f.phone.req('mc.catalog')).error.code, 'LIMIT_EXCEEDED'); assert.ok((await f.phone.req('mc.status')).result);
});
test('PAL-053: a limited phone reads its project and that project’s links, without locations or totals', async t => {
  const f = await setup(t, { role: 'limited' }), projectId = (await f.phone.req('projects.list')).result[0].id;
  await f.core.minecraft.addLink({ sourceCwd: f.other, targetPath: f.pack, policy: { remote: true, cloud: true } });
  const links = (await f.phone.req('mc.links.list', { projectId })).result; assert.equal(links.length, 1); assert.equal(links[0].targetPath, 'pack'); assert.equal(links[0].dev, '0');
  assert.equal((await f.phone.req('mc.links.list')).result.length, 1);
  const status = (await f.phone.req('mc.status')).result; assert.equal(status.linkCount, 1); assert.equal(status.indexPath, undefined); assert.equal(status.cachedJars, 0);
  // Which model may process the pack does not decide what this phone may read, and nothing it reads names a folder.
  const run = await f.phone.req('mc.run', { projectId, name: 'mc_check_parity', args: { linkId: f.link.id }, requestId: uuid() });
  assert.equal(run.result?.verdict, 'exact_match', JSON.stringify(run)); assert.ok(!JSON.stringify(run).includes(f.directory));
  for (const args of [{ packRoot: f.other }, { modRoot: f.other }, { modRoot: f.at('nothing') }]) {
    const denied = await f.phone.req('mc.run', { projectId, name: 'mc_check_parity', args: { linkId: f.link.id, ...args, ...('packRoot' in args ? { linkId: undefined } : {}) }, requestId: uuid() });
    assert.equal(denied.error?.code, 'SCOPE_DENIED', JSON.stringify(denied));
  }
  assert.equal((await f.phone.req('mc.detect', { path: f.other })).error.code, 'SCOPE_DENIED'); assert.equal((await f.phone.req('mc.detect', { path: f.at('nothing') })).error.code, 'SCOPE_DENIED');
  // Unlinking ends paging too.
  f.core.minecraft.links.remove(f.link.id);
  assert.ok((await f.phone.req('mc.page', { projectId, reportId: run.result.reportId, field: 'builtArtifacts' })).error);
});
test('PAL-061: an invented operation or argument is refused before any folder is read', async t => {
  const f = await setup(t, { role: 'owner' }), session = f.session(f.mod); let runs = 0;
  const original = f.core.minecraft.worker.run.bind(f.core.minecraft.worker); (f.core.minecraft.worker as any).run = (...args: any[]) => { runs++; return (original as any)(...args); };
  assert.ok((await f.phone.req('mc.run', { sessionId: session.id, name: 'mc_delete_everything', args: { resourceId: 'a:b' }, requestId: uuid() })).error);
  assert.ok((await f.phone.req('mc.run', { sessionId: session.id, name: 'mc_check_parity', args: { extra: 1 }, requestId: uuid() })).error); assert.equal(runs, 0);
  const names = (await f.phone.req('mc.catalog')).result.map((row: any) => row.name); assert.ok(names.includes('mc_check_parity'));
});
test('access that ends during a check ends the check', async t => {
  const f = await setup(t, { role: 'limited' }), projectId = (await f.phone.req('projects.list')).result[0].id;
  let aborted = false; const started = deferred(), ended = deferred();
  (f.core.minecraft.worker as any).run = (_name: string, _args: any, signal: AbortSignal) => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => { aborted = true; ended.resolve(); reject(signal.reason); }); started.resolve(); });
  void f.phone.req('mc.run', { projectId, name: 'mc_check_parity', args: { linkId: f.link.id }, requestId: uuid() }).catch(() => {});
  await started.promise; await f.gateway.revoke(f.phone.deviceId); await ended.promise; assert.ok(aborted);
});
test('a newer request with the same id replaces the older one, and a request can be cancelled', async t => {
  const f = await setup(t, { role: 'owner' }), session = f.session(f.mod), original = f.core.minecraft.worker.run.bind(f.core.minecraft.worker), started = deferred();
  (f.core.minecraft.worker as any).run = (_name: string, _args: any, signal: AbortSignal) => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); started.resolve(); });
  const requestId = uuid(), service = f.core.minecraft, first = service.inspect('mc_check_parity', { linkId: f.link.id }, { cwd: f.mod, requestId: `${f.phone.deviceId}:${requestId}` }); first.catch(() => {});
  await started.promise; assert.equal((await f.phone.req('mc.cancel', { requestId })).result.cancelled, true); await assert.rejects(first);
  (f.core.minecraft.worker as any).run = original;
  assert.equal((await f.phone.req('mc.run', { sessionId: session.id, name: 'mc_check_parity', args: { linkId: f.link.id }, requestId })).result.verdict, 'exact_match');
});
test('PAL-026: a phone edits one profile field and keeps the rest', async t => {
  const f = await setup(t, { role: 'owner' }); await f.core.minecraft.saveProfile({ schema: 1, label: 'Desk', copyConventions: { en: { tone: 'plain' } }, aliases: { ex: 'example' } });
  const before = (await f.phone.req('owner.mc.profile.get')).result; assert.ok(before.revision); assert.ok(before.effects);
  const saved = await f.phone.req('owner.mc.profile.patch', { set: { label: 'Phone' }, expectedRevision: before.revision }, sign()); assert.ok(saved.result, JSON.stringify(saved));
  assert.equal(saved.result.profile.label, 'Phone'); assert.deepEqual(saved.result.profile.copyConventions, { en: { tone: 'plain' } });
  assert.equal((await f.phone.req('owner.mc.profile.patch', { set: { label: 'Late' }, expectedRevision: before.revision }, sign())).error.code, 'REVISION_CONFLICT');
  // An app from before profile edits sends every field it knows; the ones it does not know stay.
  await f.phone.req('owner.mc.profile.save', { profile: { schema: 1, label: 'Old app' } }, sign());
  const after = (await f.core.minecraft.getProfile()).profile!; assert.equal(after.label, 'Old app'); assert.deepEqual(after.copyConventions, { en: { tone: 'plain' } });
});
test('PAL-003, PAL-041: evidence is attached by reference, and eligibility is decided at every call', async t => {
  const f = await setup(t, { role: 'owner' }), session = f.session(f.mod), run = await f.phone.req('mc.run', { sessionId: session.id, name: 'mc_check_parity', args: { linkId: f.link.id }, requestId: uuid() });
  const attached = await f.phone.req('mc.evidence.attach', { sessionId: session.id, reportId: run.result.reportId }, { commandId: uuid() }); assert.equal(attached.result.ref.kind, 'mc_evidence', JSON.stringify(attached)); assert.match(attached.result.problem, /may only be processed/);
  // Paused, temporary and phone-controlled conversations stop at the call, whatever was listed before.
  const tool = async (id: string) => { const value: any = await f.core.minecraft.runTool(id, 'mc_inspect_target', {}); return value.ok ? 'ok' : value.denied.code; };
  assert.equal(await tool(session.id), 'ok'); f.core.settings.paused = true; assert.notEqual(await tool(session.id), 'ok'); f.core.settings.paused = false; assert.equal(await tool(session.id), 'ok');
  assert.notEqual(await tool(f.session(f.mod, 'codex', { temporary: true } as any).id), 'ok');
  assert.notEqual(await tool(f.session(f.mod, 'ollama', { remote: { deviceId: randomUUID(), role: 'limited' }, effectivePolicy: 'restricted' } as any).id), 'ok');
  renameSync(f.pack, f.at('gone')); assert.ok((await f.phone.req('mc.evidence.attach', { sessionId: session.id, reportId: run.result.reportId }, { commandId: uuid() })).error);
});
