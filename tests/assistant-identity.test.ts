import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { paths, stockPalStateDir } from '../broker/paths.ts';
import { Core } from '../broker/core.ts';
import { Store } from '../broker/store.ts';
import { defaultPersonality, personalityInstructions, validateAssistantName } from '../broker/personality.ts';

test('identity migrates old profiles, persists independently, and rejects invalid changes atomically', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pal-mc-identity-'));
  const store = new Store(directory);
  store.set('settings', { personality: 'Keep my voice', quiet: true });
  const core = new Core(store);
  t.after(async () => { await core.close(); await rm(directory, { recursive: true, force: true }); });
  assert.equal(core.settings.assistantName, 'PAL');
  assert.equal(core.settings.avatar, 'pal');
  await core.updateSettings({ assistantName: '  Étoile ✦  ' });
  assert.equal(core.settings.assistantName, 'Étoile ✦');
  const saved = structuredClone(core.settings), revision = core.store.get('settingsRevision', '0');
  for (const assistantName of [12, false, {}, [], 'a'.repeat(65), 'bad\nname', '\tName', '\0Name', 'Name\u202e', 'Name\u200b', '\ud800']) {
    await assert.rejects(core.updateSettings({ assistantName, personality: 'Must not save', avatar: 'pal' }), /name/);
    assert.deepEqual(core.settings, saved);
    assert.equal(core.store.get('settingsRevision', '0'), revision);
  }
  await assert.rejects(core.updateSettings({ avatar: 'pal', assistantName: 'Lost update', expectedRevision: '0' }), /changed on another client/);
  const reopened = new Store(directory);
  try { assert.deepEqual(reopened.settings(), saved); } finally { reopened.close(); }
  await core.updateSettings({ assistantName: '   ' });
  assert.equal(core.settings.assistantName, 'PAL');
  await core.updateSettings({ assistantName: null, avatar: null });
  assert.equal(core.settings.avatar, 'pal');
  assert.equal(core.settings.personality, 'Keep my voice');
  store.set('settings', { ...saved, avatar: 'unavailable', assistantName: 'bad\nname' });
  assert.equal(store.settings().avatar, 'pal');
  assert.equal(store.settings().assistantName, 'PAL');
});

test('PALForMC isolates state in pal-mc without touching stock PAL or legacy cere databases', async t => {
  const base = await mkdtemp(join(tmpdir(), 'pal-mc-isolate-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const legacy = join(base, 'cere');
  const stockPal = join(base, 'pal');
  await mkdir(legacy);
  await mkdir(stockPal);
  const old = new DatabaseSync(join(legacy, 'cere.sqlite'));
  old.exec(`CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  old.close();
  // Simulate desktop-layout.ini-only directory under pal/ (must NOT shadow cere.sqlite in stockPalStateDir).
  const previous = { ...process.env };
  try {
    delete process.env.PAL_MC_STATE_DIR;
    delete process.env.PAL_STATE_DIR;
    delete process.env.CERE_STATE_DIR;
    process.env.XDG_STATE_HOME = base;
    assert.equal(paths().state, join(base, 'pal-mc'));
    assert.equal(stockPalStateDir(process.env), legacy);
  } finally {
    for (const key of ['XDG_STATE_HOME', 'PAL_MC_STATE_DIR', 'PAL_STATE_DIR', 'CERE_STATE_DIR']) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('legacy avatar ids are normalized before persistence and identity conflict checks', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pal-avatar-migration-'));
  const store = new Store(directory);
  store.db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)').run('settings', JSON.stringify({
    avatar: 'cere_default', assistantName: 'Independent name', personality: 'Independent personality', quiet: true,
  }));
  const core = new Core(store);
  t.after(async () => { await core.close(); await rm(directory, { recursive: true, force: true }); });
  assert.equal(core.settings.avatar, 'pal');
  assert.equal(core.settings.assistantName, 'Independent name');
  assert.equal(core.settings.personality, 'Independent personality');
  assert.equal(store.get<any>('settings', {}).avatar, 'pal');

  await core.updateSettings({ avatar: 'cere_default', expectedIdentity: {
    avatar: 'cere_default', assistantName: core.settings.assistantName, personality: core.settings.personality,
  }});
  assert.equal(core.settings.avatar, 'pal');
  assert.equal(store.get<any>('settings', {}).avatar, 'pal');
});

test('names remain literal data in instructions without rewriting custom personality', () => {
  assert.equal(defaultPersonality, '');
  assert.equal(validateAssistantName('🜁 Étoile'), '🜁 Étoile');
  assert.equal(validateAssistantName('x'.repeat(64)), 'x'.repeat(64));
  for (const name of ['Daemona', '$&', 'Nova "the bright"', '<b>Nova</b>']) {
    const instructions = personalityInstructions(defaultPersonality, name);
    assert.match(instructions, /No added persona is selected/);
    assert.ok(instructions.includes(JSON.stringify(name)));
    assert.ok(!instructions.includes('You are PAL,'));
    assert.ok(!instructions.includes('sharp-tongued desktop companion'));
  }
});
