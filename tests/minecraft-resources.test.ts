import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Core } from '../broker/core.ts';
import { Store } from '../broker/store.ts';
import { resourceResolutionSchema } from '../broker/minecraft/types.ts';
import { writeZipFile } from './fixtures/minecraft-zip.ts';

function makeTmp(prefix = 'pal-mc-res-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('T-02 (a, b, c, d): override vs merge tags (replace:false/true), builtin_packs Pack.Position.TOP, unknown order refusal, and programmatic hook partial_static', async () => {
  const root = makeTmp();
  const stateDir = join(root, 'state');
  const packDir = join(root, 'pack');
  mkdirSync(join(packDir, 'mods'), { recursive: true });
  mkdirSync(join(packDir, 'resourcepacks'), { recursive: true });
  writeFileSync(join(packDir, 'minecraftinstance.json'), JSON.stringify({
    name: 'Test Pack',
    gameVersion: '1.20.1',
    baseModLoader: { name: 'forge-47.3.0' },
  }));

  // Base mod JAR with loot table + tag + embedded builtin_packs/lutum + StarterPolicy & AddPackFindersEvent class string
  writeZipFile(join(packDir, 'mods/base-1.0.0.jar'), [
    { name: 'META-INF/mods.toml', content: `[[mods]]\nmodId="runic"\nversion="1.0.0"\n` },
    { name: 'pack.mcmeta', content: JSON.stringify({ pack: { pack_format: 15, description: 'Base' } }) },
    { name: 'data/runic/loot_tables/bags/druid.json', content: JSON.stringify({ pools: [{ rolls: 1, entries: ['base_herb'] }] }) },
    { name: 'builtin_packs/lutum/pack.mcmeta', content: JSON.stringify({ pack: { pack_format: 15, description: 'Lutum' } }) },
    { name: 'builtin_packs/lutum/data/runic/loot_tables/bags/druid.json', content: JSON.stringify({ pools: [{ rolls: 2, entries: ['lutum_staff'] }] }) },
    // Tag with replace:false in base and replace:false in builtin_packs/lutum
    { name: 'data/minecraft/tags/blocks/mineable/axe.json', content: JSON.stringify({ replace: false, values: ['runic:oak_totem'] }) },
    { name: 'builtin_packs/lutum/data/minecraft/tags/blocks/mineable/axe.json', content: JSON.stringify({ replace: false, values: ['runic:birch_totem'] }) },
    // Tag with replace:true in builtin_packs/lutum
    { name: 'data/minecraft/tags/items/starter_weapons.json', content: JSON.stringify({ replace: false, values: ['minecraft:wooden_sword'] }) },
    { name: 'builtin_packs/lutum/data/minecraft/tags/items/starter_weapons.json', content: JSON.stringify({ replace: true, values: ['runic:druid_staff'] }) },
    // Bytecode/source hook marker for StarterPolicy + AddPackFindersEvent + Pack$Position TOP
    { name: 'com/example/PackSetup.class', content: 'AddPackFindersEvent Pack$Position TOP StarterPolicy' },
  ]);

  // Resource packs with options.txt ordering
  writeZipFile(join(packDir, 'resourcepacks/pack-a.zip'), [
    { name: 'pack.mcmeta', content: JSON.stringify({ pack: { pack_format: 15, description: 'A' } }) },
    { name: 'assets/runic/lang/en_us.json', content: JSON.stringify({ 'item.runic.staff': 'Staff A' }) },
  ]);
  writeZipFile(join(packDir, 'resourcepacks/pack-b.zip'), [
    { name: 'pack.mcmeta', content: JSON.stringify({ pack: { pack_format: 15, description: 'B' } }) },
    { name: 'assets/runic/lang/en_us.json', content: JSON.stringify({ 'item.runic.staff': 'Staff B' }) },
  ]);
  writeFileSync(join(packDir, 'options.txt'), `resourcePacks:["vanilla","mod_resources","file/pack-a.zip","file/pack-b.zip"]\n`);

  const store = new Store(stateDir);
  const core = new Core(store);
  try {
    // (a) + (d): loot table override (mod vs builtin_packs/lutum) + programmatic hook partial_static
    const resLoot = await core.rpc('mc.resolveResource', {
      targetRoot: packDir,
      resourceId: 'data/runic/loot_tables/bags/druid.json',
    });
    resourceResolutionSchema.parse(resLoot);
    assert.equal(resLoot.semantics, 'override');
    // The mod may offer its embedded pack, but nothing here shows that it is switched on. A TOP position in the
    // code says where it would stand, not that it stands there, so no copy is declared the winner (PAL-009, PAL-010).
    assert.equal(resLoot.winner, null);
    assert.equal(resLoot.layers.length, 2);
    assert.equal(resLoot.layers.find((l: any) => l.sourceKind === 'builtin_pack')?.state, 'indeterminate');
    assert.equal(resLoot.layers.find((l: any) => l.sourceKind === 'mod_jar')?.state, 'active');
    assert.equal(resLoot.confidence, 'unknown');
    assert.ok(resLoot.programmaticHooks.some((h: any) => h.kind === 'AddPackFindersEvent'));
    assert.ok(resLoot.programmaticHooks.some((h: any) => h.kind === 'DynamicNormalizer'));
    assert.ok(resLoot.runtimeCheckHint && resLoot.runtimeCheckHint.includes('/reload'));

    // (b1): additive tag merge (`replace: false`)
    const resTagMerge = await core.rpc('mc.resolveResource', {
      targetRoot: packDir,
      resourceId: 'data/minecraft/tags/blocks/mineable/axe.json',
    });
    assert.equal(resTagMerge.isTag, true);
    assert.equal(resTagMerge.semantics, 'merge');
    // Values an unconfirmed pack would add are not part of a merged answer; they stay visible on its layer.
    assert.equal(resTagMerge.mergedTagValues, null);
    assert.deepEqual(resTagMerge.layers.map((l: any) => [l.state, l.tagValues]).sort(), [['active', ['runic:oak_totem']], ['indeterminate', ['runic:birch_totem']]]);

    // (b2): replacing tag (`replace: true`)
    const resTagReplace = await core.rpc('mc.resolveResource', {
      targetRoot: packDir,
      resourceId: 'data/minecraft/tags/items/starter_weapons.json',
    });
    assert.equal(resTagReplace.semantics, 'merge');
    assert.equal(resTagReplace.mergedTagValues, null);

    // Resource pack ordering via options.txt (pack-b.zip is listed after pack-a.zip -> wins!)
    const resLang = await core.rpc('mc.resolveResource', {
      targetRoot: packDir,
      resourceId: 'assets/runic/lang/en_us.json',
    });
    assert.equal(resLang.orderSource, 'options_txt');
    assert.equal(resLang.winner?.sourceName, 'pack-b.zip');
    assert.equal(resLang.confidence, 'verified_static');

    // (c): External datapacks present without world level.dat order -> orderSource: 'unknown', winner: null!
    mkdirSync(join(packDir, 'datapacks/custom-dp/data/runic/loot_tables/bags'), { recursive: true });
    writeFileSync(join(packDir, 'datapacks/custom-dp/pack.mcmeta'), JSON.stringify({ pack: { pack_format: 15, description: 'Custom' } }));
    writeFileSync(join(packDir, 'datapacks/custom-dp/data/runic/loot_tables/bags/druid.json'), JSON.stringify({ pools: [] }));
    const resUnknown = await core.rpc('mc.resolveResource', {
      targetRoot: packDir,
      resourceId: 'runic:loot_tables/bags/druid.json',
    });
    assert.equal(resUnknown.orderSource, 'unknown');
    assert.equal(resUnknown.winner, null);
    assert.equal(resUnknown.confidence, 'unknown');
    assert.equal(resUnknown.layers.length, 3);
  } finally {
    await core.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('T-11 (c, e) & T-13 (Holdout 2): blocks symlink escape, tolerates JSON5/commented JSON, resolves standalone resource pack, and warns on 1.21 plural datapack paths', async () => {
  const root = makeTmp();
  const stateDir = join(root, 'state');
  const secretOutside = join(root, 'outside-secret');
  mkdirSync(join(secretOutside, 'assets/minecraft/lang'), { recursive: true });
  writeFileSync(join(secretOutside, 'assets/minecraft/lang/en_us.json'), JSON.stringify({ secret: 'SHOULD_NEVER_READ' }));

  // Pack with symlink escape + JSON5 commented file
  const packDir = join(root, 'pack-sec');
  mkdirSync(join(packDir, 'resourcepacks/commented/assets/demo/lang'), { recursive: true });
  writeFileSync(join(packDir, 'minecraftinstance.json'), JSON.stringify({
    name: 'MC 1.21.1 Pack',
    gameVersion: '1.21.1',
    baseModLoader: { name: 'neoforge-21.1.148' },
  }));
  symlinkSync(secretOutside, join(packDir, 'resourcepacks/escape-link'));
  writeFileSync(join(packDir, 'resourcepacks/commented/pack.mcmeta'), JSON.stringify({ pack: { pack_format: 34, description: 'JSON5' } }));
  writeFileSync(join(packDir, 'resourcepacks/commented/assets/demo/lang/en_us.json'), `// JSON5 style comment\n{\n  "item.demo.orb": "Orb",\n}\n`);
  writeFileSync(join(packDir, 'options.txt'), `resourcePacks:["vanilla","file/commented","file/escape-link"]\n`);

  // Plural datapack folder in 1.21.1 pack -> packFormatWarnings
  mkdirSync(join(packDir, 'mods'), { recursive: true });
  writeZipFile(join(packDir, 'mods/oldformat-1.0.jar'), [
    { name: 'META-INF/neoforge.mods.toml', content: `[[mods]]\nmodId="oldfmt"\nversion="1.0"\n` },
    { name: 'pack.mcmeta', content: JSON.stringify({ pack: { pack_format: 15, description: 'Old' } }) },
    { name: 'data/oldfmt/recipes/sword.json', content: JSON.stringify({ type: 'minecraft:crafting_shaped' }) },
  ]);

  // Holdout 2: Standalone resource pack repo (LycanitesRedux pattern, no Gradle, sparse override)
  const standaloneRp = join(root, 'lycanites-redux');
  mkdirSync(join(standaloneRp, 'assets/lycanitesmobs/textures/entity'), { recursive: true });
  writeFileSync(join(standaloneRp, 'pack.mcmeta'), JSON.stringify({ pack: { pack_format: 15, description: 'Sparse Override Pack' } }));
  writeFileSync(join(standaloneRp, 'assets/lycanitesmobs/textures/entity/kobold.png'), 'PNG_FAKE');

  const store = new Store(stateDir);
  const core = new Core(store);
  try {
    // Symlink escape refused
    const resEscape = await core.rpc('mc.resolveResource', {
      targetRoot: packDir,
      resourceId: 'assets/minecraft/lang/en_us.json',
    });
    assert.equal(resEscape.layers.length, 0);
    assert.ok(resEscape.notes.some((n: string) => n.includes('SYMLINK_ESCAPE')));

    // JSON5 tolerance
    const resJson5 = await core.rpc('mc.resolveResource', {
      targetRoot: packDir,
      resourceId: 'assets/demo/lang/en_us.json',
    });
    assert.equal(resJson5.winner?.syntaxNote, 'non_strict_json');

    // Singular vs plural datapack alias + pack_format warning on 1.21.1
    const resAlias = await core.rpc('mc.resolveResource', {
      targetRoot: packDir,
      resourceId: 'data/oldfmt/recipe/sword.json',
    });
    assert.equal(resAlias.layers.length, 1);
    assert.equal(resAlias.layers[0].entryPath, 'data/oldfmt/recipes/sword.json');
    assert.ok(resAlias.packFormatWarnings.some((w: string) => w.includes('pack_format 15, expected 48')));
    assert.ok(resAlias.packFormatWarnings.some((w: string) => w.includes('plural folder "recipes/"')));

    // Holdout 2: Standalone resource pack resolves cleanly without Gradle/Java
    const resHoldout2 = await core.rpc('mc.resolveResource', {
      targetRoot: standaloneRp,
      resourceId: 'lycanitesmobs:textures/entity/kobold.png',
    });
    assert.equal(resHoldout2.winner?.sourceKind, 'resource_pack');
    assert.equal(resHoldout2.winner?.packFormat, 15);
    assert.equal(resHoldout2.confidence, 'verified_static');
  } finally {
    await core.close();
    rmSync(root, { recursive: true, force: true });
  }
});
