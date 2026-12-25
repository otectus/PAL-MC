/**
 * WP-1.1b Verification: Core privacy & permission hardening (F-01), fullscreen corner bubble
 * failed-turn cards (F-02), multi-root & recipe/branch handoff fixes (F-03), modding hygiene,
 * collection mask cleanup, and isolated pal-mc state / read-only stock PAL import (F-04).
 * Covers T-05 and T-14 from PAL_Minecraft_Verification.md.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Core } from '../broker/core.ts';
import { Store } from '../broker/store.ts';
import { paths } from '../broker/paths.ts';
import { continuityBlock } from '../broker/context-plan.ts';
import { localOnly, sourcePolicy } from '../broker/tools/contracts.ts';
import { excludedDirectories, palIgnore } from '../broker/workspace/policy.ts';
import { applyStockPalImport, previewStockPalImport } from '../broker/stock-import.ts';
import { workbenchFixture, skipWithoutHelper } from './fixtures/workbench.ts';
import type { OllamaMessage } from '../broker/ollama.ts';

test('T-05: files_list, files_find, and files_stat tag results with root [sourcePolicy]', { skip: skipWithoutHelper }, async t => {
  const f = await workbenchFixture(t);
  const { session, root } = await f.session({ write: true, destinations: { remote: false, cloud: false } });
  await writeFile(join(f.project, 'secret_mod.cfg'), 'api_token=local_only_secret\n');
  await f.core.workbench.prepare(session.id, AbortSignal.timeout(5000));

  for (const [tool, args] of [
    ['files_list', { rootId: root.id }],
    ['files_find', { rootId: root.id, namePattern: 'secret' }],
    ['files_stat', { rootId: root.id, path: 'secret_mod.cfg' }],
  ] as const) {
    const result = await f.core.workbench.call(session.id, tool, args, AbortSignal.timeout(5000));
    assert.equal(result.status, 'completed', `${tool} failed: ${result.summary}`);
    assert.deepEqual((result as any)[sourcePolicy], localOnly, `${tool} must attach [sourcePolicy]`);
  }
});

test('T-05: multi-root ChangeSet enforces strictest() policy across all roots (no .find() bypass)', { skip: skipWithoutHelper }, async t => {
  const f = await workbenchFixture(t);
  const rootADir = join(f.directory, 'root-cloud');
  const rootBDir = join(f.directory, 'root-local');
  await mkdir(rootADir, { recursive: true });
  await mkdir(rootBDir, { recursive: true });
  await writeFile(join(rootADir, 'public.txt'), 'hello cloud\n');
  await writeFile(join(rootBDir, 'private.txt'), 'SUPER_SECRET_MOD_KEY=99999\n');

  const { session } = await f.session({ write: true, destinations: { remote: true, cloud: true } });
  const rootA = await f.core.workbench.roots.add(session.id, rootADir, { write: true, destinations: { remote: true, cloud: true } }, true);
  const rootB = await f.core.workbench.roots.add(session.id, rootBDir, { write: true, destinations: { remote: false, cloud: false } }, false);

  const statA = await f.core.workbench.dispatch('files.stat', { sessionId: session.id, rootId: rootA.id, path: 'public.txt' }) as any;
  const statB = await f.core.workbench.dispatch('files.stat', { sessionId: session.id, rootId: rootB.id, path: 'private.txt' }) as any;
  const set = await f.core.workbench.changes.propose(session.id, [
    { kind: 'patch_text', rootId: rootA.id, path: 'public.txt', baseVersion: statA.version, content: 'hello cloud 2\n' },
    { kind: 'patch_text', rootId: rootB.id, path: 'private.txt', baseVersion: statB.version, content: 'SUPER_SECRET_MOD_KEY=00000\n' },
  ], { reason: 'Mixed-root update', origin: 'user' }, AbortSignal.timeout(5000));

  // Configure a cloud helper; reviewing the mixed ChangeSet MUST be refused because rootB is localOnly.
  await f.core.updateSettings({ workbench: { helper: { provider: 'openai', model: 'gpt-4o-mini' } } });
  const result = await f.core.workbench.helpers.run(session.id, 'code_review', 'Review changes', [], set.id, AbortSignal.timeout(5000));
  assert.equal(result.status, 'failed');
  assert.match(result.summary, /may not be sent to the helper/i);
});

test('T-05: specialists.run and specialists.panel preserve [sourcePolicy] on local-only inputs', { skip: skipWithoutHelper }, async t => {
  const f = await workbenchFixture(t, [
    () => ({ content: JSON.stringify({ observations: ['Reviewed secret local config'], suggestions: [], unresolved: [] }) }),
    () => ({ content: JSON.stringify({ observations: ['Second specialist review'], suggestions: [], unresolved: [] }) }),
  ]);
  const { session, root } = await f.session({ write: false, destinations: { remote: false, cloud: false } });
  await writeFile(join(f.project, 'local-notes.txt'), 'CONFIDENTIAL_PACK_TOKEN_42\n');
  await f.core.updateSettings({ workbench: { helper: { provider: 'ollama', model: 'plain:latest' } } });

  const listed = f.core.specialists.list().specialists;
  const reviewer = listed.find(s => s.role === 'document_summary') || listed[0];
  assert.ok(reviewer);

  const single = await f.core.specialists.run(session.id, {
    specialist: reviewer.id,
    request: 'Summarize local-notes.txt',
    inputs: [{ kind: 'file', rootId: root.id, path: 'local-notes.txt' }],
  }, AbortSignal.timeout(10000));
  assert.equal(single.status, 'completed');
  assert.deepEqual((single as any)[sourcePolicy], localOnly, 'specialists.run must preserve [sourcePolicy]');

  const panel = await f.core.specialists.panel(session.id, [
    { specialist: reviewer.id, request: 'Summarize local-notes.txt', inputs: [{ kind: 'file', rootId: root.id, path: 'local-notes.txt' }] },
  ], undefined, AbortSignal.timeout(10000));
  assert.equal(panel.status, 'completed');
  assert.deepEqual((panel as any)[sourcePolicy], localOnly, 'specialists.panel must preserve strictest [sourcePolicy]');
});

test('T-05: memory_search tags [sourcePolicy] when allowCloudMemory is false', { skip: skipWithoutHelper }, async t => {
  const f = await workbenchFixture(t);
  await f.core.updateSettings({ memory: { enabled: true, allowCloudMemory: false } });
  const { session } = await f.session({ write: false, destinations: { remote: false, cloud: false } });

  const result = await f.core.callTool(session.id, 'memory_search', { query: 'runic classes' }, AbortSignal.timeout(5000));
  assert.deepEqual((result as any)[sourcePolicy], localOnly, 'memory_search must carry localOnly [sourcePolicy] when allowCloudMemory=false');
});

test('T-05: assistant replies inherit local-only taint and <pal_continuity> redacts restricted turns on cloud route', async t => {
  const secret = 'ULTRA_SECRET_LOCAL_ONLY_TOKEN_88412';
  const groups: OllamaMessage[][] = [
    [
      { role: 'user', content: 'Read the local config file.' },
      { role: 'tool', tool_name: 'files_read', content: `1| token=${secret}`, restricted: localOnly },
      { role: 'assistant', content: `The token in the file is ${secret}.`, restricted: localOnly },
    ],
    [
      { role: 'user', content: 'And what is 2 + 2?' },
      { role: 'assistant', content: '2 + 2 = 4.' },
    ],
  ];

  // Local route retains full excerpt
  const localContinuity = continuityBlock(groups, 800, 'local');
  assert.ok(localContinuity.text.includes(secret), 'local route should retain local continuity');

  // Cloud route MUST redact restricted assistant reply and leak zero secret characters
  const cloudContinuity = continuityBlock(groups, 800, 'cloud');
  assert.ok(!cloudContinuity.text.includes(secret), 'cloud continuity MUST NOT contain restricted secret');
  assert.ok(cloudContinuity.text.includes('[Withheld by destination policy]'));
  assert.ok(cloudContinuity.text.includes('2 + 2 = 4.'), 'non-restricted turn remains intact');

  // End-to-end Ollama turn: local-only tool result taints the persisted assistant message
  const dir = await mkdtemp(join(tmpdir(), 'pal-mc-ollama-taint-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const f = await workbenchFixture(t, [
    () => ({ content: '', tool_calls: [{ id: 'tc-1', function: { name: 'files_read', arguments: { path: 'local.txt' } } }] }),
    () => ({ content: `Found secret ${secret}` }),
  ]);
  const { session } = await f.session({ write: false, destinations: { remote: false, cloud: false } });
  await writeFile(join(f.project, 'local.txt'), `secret=${secret}\n`);
  await f.core.send({ id: session.id, text: 'Inspect local.txt' });
  await f.finished(session.id);

  const history = f.core.store.get<OllamaMessage[]>('ollama:' + session.id, []);
  const assistantReplies = history.filter(m => m.role === 'assistant' && m.content.includes(secret));
  assert.equal(assistantReplies.length, 1, 'expected persisted assistant reply');
  assert.deepEqual(assistantReplies[0].restricted, localOnly, 'assistant reply must inherit localOnly taint from tool result');
});

test('T-14 / F-02: failed turns emit kind:"failed" completion cards for corner ApprovalBubble', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pal-mc-fail-card-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const core = new Core(new Store(dir), (_session, hooks) => ({
    async send() {
      hooks.event({ type: 'error', text: 'Simulated Gradle build failure in RunicClasses' });
    },
    async interrupt() {},
    async close() {},
  }));
  t.after(() => core.close());
  const session = await core.create({ provider: 'codex', cwd: dir, trusted: true });
  await core.send({ id: session.id, text: 'Run check' });
  await new Promise(resolve => setTimeout(resolve, 60));

  const failedCard = core.completions.find(c => c.sessionId === session.id && c.kind === 'failed');
  assert.ok(failedCard, 'failed turn must emit a kind:"failed" RunCompletion');
  assert.equal(failedCard.companion, undefined, 'failed card must surface on ApprovalBubble (not suppressed as companion)');
  assert.match(failedCard.message.text, /Simulated Gradle build failure/);
});

test('F-03: @ reference picker searches all 8 roots, recipes preserve workbench, and branch preserves roots with explicit trust', { skip: skipWithoutHelper }, async t => {
  const f = await workbenchFixture(t);
  const rootDirs: string[] = [];
  for (let i = 0; i < 6; i++) {
    const d = join(f.directory, `mod-root-${i}`);
    await mkdir(d, { recursive: true });
    await writeFile(join(d, `unique_marker_${i}.txt`), `content ${i}\n`);
    rootDirs.push(d);
  }
  const { session } = await f.session({ write: false, destinations: { remote: false, cloud: false } });
  for (let i = 0; i < rootDirs.length; i++) {
    await f.core.workbench.roots.add(session.id, rootDirs[i], { write: false, destinations: { remote: false, cloud: false } }, false);
  }
  assert.equal(f.core.workbench.roots.list(session.id).length, 7);

  // Root #7 (index 5, well past old .slice(0, 4)) MUST appear in references.search!
  const candidates = await f.core.workbench.references.search(session, 'unique_marker_5', AbortSignal.timeout(5000));
  assert.ok(candidates.some(c => c.label === 'unique_marker_5.txt'), '7th root must be searchable in @ picker');

  // Recipe save MUST preserve p.workbench metadata
  const saved = await f.core.rpc('recipes.save', {
    name: 'MC Parity Check',
    description: 'Check parity',
    inputs: [],
    instructions: 'Run mc_check_parity',
    expectedOutput: 'Parity summary',
    permissions: { nativeAccess: [], description: 'Read-only parity check' },
    runtime: { maxSeconds: 60, maxTurns: 1 },
    workbench: { capabilities: ['files'], outputs: ['parity-report'] },
  });
  assert.deepEqual(saved.workbench, { capabilities: ['files'], outputs: ['parity-report'] });

  // Branching to a CLI provider MUST refuse auto-trusting when trusted: false, and succeed with explicit trusted: true preserving roots
  await assert.rejects(
    f.core.rpc('session.branch', { id: session.id, text: 'Continue in branch', provider: 'codex', trusted: false }),
    /trust/i,
  );
  const branched = await f.core.rpc('session.branch', { id: session.id, text: 'Continue in branch', trusted: true });
  const branchRoots = f.core.workbench.roots.list(branched.id);
  assert.equal(branchRoots.length, 7, 'branched session should preserve all 7 workspace roots');
});

test('F-04 & T-14: modding excluded dirs, .palignore, collection empty-mask prune, pal-mc isolation, and RO stock PAL import', async t => {
  // 1. Modding runtime/scratch dirs are excluded
  for (const dir of ['run', 'runs', 'run-client', 'run-server', 'run-data', '.worktrees', '.port-work', '.extract', '.decompiled']) {
    assert.ok(excludedDirectories.includes(dir), `excludedDirectories must include ${dir}`);
  }

  // 2. .palignore applies as a whole, comments aside, and its rules never reach out of the folder
  const rootDir = await mkdtemp(join(tmpdir(), 'pal-mc-ignore-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  await writeFile(join(rootDir, '.palignore'), '# comment\nscratch-out/\nlogs/*.log\n../escape\n');
  const ignored = await palIgnore(rootDir);
  assert.ok(ignored.dirs.includes('scratch-out'));
  assert.deepEqual([await ignored.hides('logs/a.log', false), await ignored.hides('logs/a.txt', false), await ignored.hides('x/scratch-out/a', false), await ignored.hides('escape', false)], [true, false, true, false]);

  // 3. Collection removal prunes empty [] bindings instead of leaving behind a suppression mask
  const colDir = await mkdtemp(join(tmpdir(), 'pal-mc-col-mask-'));
  t.after(() => rm(colDir, { recursive: true, force: true }));
  const core = new Core(new Store(colDir), () => ({ async send() {}, async interrupt() {}, async close() {} }));
  t.after(() => core.close());
  await core.memory.ready;
  const created = await core.collections.create({ name: 'Temp Mod Docs' });
  await core.collections.bind({ id: created.id, target: 'prefix', path: rootDir, bound: true });
  assert.deepEqual((await core.collections.list()).bindings.prefixes?.[rootDir], [created.id]);
  await core.collections.remove({ id: created.id, expectedRevision: created.revision, confirmed: true });
  assert.equal((await core.collections.list()).bindings.prefixes?.[rootDir], undefined, 'deleting the last collection must delete the prefix key rather than leaving []');

  // 4. Default paths() resolves to pal-mc with zero cere fallback
  const isolated = paths({ HOME: '/tmp/fake-home', XDG_RUNTIME_DIR: '/tmp/fake-run', CERE_STATE_DIR: '/tmp/should-be-ignored' } as any);
  assert.equal(isolated.state, '/tmp/fake-home/.local/state/pal-mc');
  assert.equal(isolated.config, '/tmp/fake-home/.config/pal-mc');
  assert.equal(isolated.runtime, '/tmp/fake-run/pal-mc');

  // 5. Opt-in stock PAL import reads strictly read-only without mutating source DB
  const stockDir = await mkdtemp(join(tmpdir(), 'pal-stock-ro-'));
  t.after(() => rm(stockDir, { recursive: true, force: true }));
  const stockStore = new Store(stockDir);
  stockStore.set('settings', { personality: 'Verify everything first.', ollama: { host: 'http://127.0.0.1:11434' } });
  stockStore.set('behaviorPresets', { revision: '1', items: [{ id: 'p1', label: 'Strict', text: 'Be strict.' }] });
  stockStore.close();
  const dbPath = join(stockDir, 'pal.sqlite');
  const beforeStat = await stat(dbPath);

  const preview = previewStockPalImport(stockDir);
  assert.equal(preview.available, true);
  assert.equal(preview.items.personality, true);
  assert.equal(preview.items.behaviorPresets, 1);

  const applied = applyStockPalImport(core.store, { personality: true, presets: true, sourceOverride: stockDir });
  assert.ok(applied.imported.includes('personality'));
  assert.equal((core.store.get<any>('settings', {})).personality, 'Verify everything first.');

  const afterStat = await stat(dbPath);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs, 'stock PAL DB must never be modified by read-only import');
  assert.equal(afterStat.size, beforeStat.size);
});
