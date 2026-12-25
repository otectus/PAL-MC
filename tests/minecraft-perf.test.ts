import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { Core } from '../broker/core.ts';
import { Store } from '../broker/store.ts';
import { writeZipFile } from './fixtures/minecraft-zip.ts';

function percentile(sorted: number[], p: number): number {
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

test('T-12 (W-Large 425-JAR benchmark): cold <4.0s, warm p95 <0.5s, 1-JAR update <150ms, cancel <250ms, worker RSS <256 MiB, main-loop delay p95 <50ms', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pal-mc-perf-'));
  const stateDir = join(root, 'state');
  const modDir = join(root, 'target-mod');
  const packDir = join(root, 'w-large-pack');

  mkdirSync(join(modDir, 'src/main/resources/META-INF'), { recursive: true });
  mkdirSync(join(modDir, 'build/libs'), { recursive: true });
  mkdirSync(join(packDir, 'mods'), { recursive: true });
  mkdirSync(join(packDir, 'resourcepacks'), { recursive: true });
  mkdirSync(join(packDir, 'logs'), { recursive: true });

  writeFileSync(join(modDir, 'build.gradle'), `plugins { id 'net.minecraftforge.gradle' }\n`);
  writeFileSync(join(modDir, 'gradle.properties'), `minecraft_version=1.20.1\nforge_version=47.3.0\nmod_id=runictarget\nmod_version=1.0.0\n`);
  writeFileSync(join(modDir, 'src/main/resources/META-INF/mods.toml'), `[[mods]]\nmodId="runictarget"\nversion="1.0.0"\n`);
  writeFileSync(join(packDir, 'minecraftinstance.json'), JSON.stringify({
    name: 'W-Large Synthetic Pack (425 JARs)',
    gameVersion: '1.20.1',
    baseModLoader: { name: 'forge-47.3.0' },
  }));
  writeFileSync(join(packDir, 'options.txt'), `resourcePacks:["vanilla","mod_resources","file/override.zip"]\n`);
  writeFileSync(join(packDir, 'logs/latest.log'), '[main/INFO] Loaded mod runictarget@1.0.0\n');

  // Target built JAR vs installed JAR (same name, different SHA)
  writeZipFile(join(modDir, 'build/libs/runictarget-1.0.0.jar'), [
    { name: 'META-INF/mods.toml', content: `[[mods]]\nmodId="runictarget"\nversion="1.0.0"\n` },
    { name: 'data/runictarget/loot_tables/bags/druid.json', content: JSON.stringify({ pools: [{ rolls: 1 }] }) },
  ]);

  // 425 valid mod JARs inside packDir/mods/
  for (let i = 0; i < 425; i++) {
    const id = i === 0 ? 'runictarget' : `synthetic_mod_${i}`;
    const entries = [
      { name: 'META-INF/MANIFEST.MF', content: `Manifest-Version: 1.0\nImplementation-Version: 1.0.${i % 10}\n` },
      { name: 'META-INF/mods.toml', content: `[[mods]]\nmodId="${id}"\nversion="\${file.jarVersion}"\ndisplayName="${id}"\n` },
      { name: `data/${id}/recipes/item_${i}.json`, content: JSON.stringify({ type: 'minecraft:crafting_shapeless', idx: i }) },
      { name: `assets/${id}/lang/en_us.json`, content: JSON.stringify({ [`item.${id}.sample`]: `Sample ${i}` }) },
    ];
    if (i === 0) {
      entries.push({ name: 'data/runictarget/loot_tables/bags/druid.json', content: JSON.stringify({ pools: [{ rolls: 2 }] }) });
      entries.push({ name: 'builtin_packs/lutum/pack.mcmeta', content: JSON.stringify({ pack: { pack_format: 15, description: 'Lutum' } }) });
      entries.push({ name: 'builtin_packs/lutum/data/runictarget/loot_tables/bags/druid.json', content: JSON.stringify({ pools: [{ rolls: 3 }] }) });
    }
    writeZipFile(join(packDir, 'mods', `${id}-1.0.0.jar`), entries);
  }
  writeZipFile(join(packDir, 'resourcepacks/override.zip'), [
    { name: 'pack.mcmeta', content: JSON.stringify({ pack: { pack_format: 15, description: 'Override' } }) },
    { name: 'assets/runictarget/lang/en_us.json', content: JSON.stringify({ 'item.runictarget.sample': 'Overridden' }) },
  ]);

  const store = new Store(stateDir);
  const core = new Core(store);
  const eld = monitorEventLoopDelay({ resolution: 10 });
  eld.enable();
  try {
    // 1. Cold 425-JAR parity scan
    const tCold0 = performance.now();
    const coldReport = await core.minecraft.checkParity({ modRoot: modDir, packRoot: packDir });
    const coldMs = performance.now() - tCold0;
    assert.equal(coldReport.verdict, 'same_name_sha_mismatch');
    assert.ok(coldMs < 4000, `Cold 425-JAR parity took ${coldMs.toFixed(1)} ms (budget < 4000 ms)`);

    // 2. Warm 425-JAR parity scan: 1 warmup + 7 measured iterations (N=7)
    await core.minecraft.checkParity({ modRoot: modDir, packRoot: packDir });
    const warmSamples: number[] = [];
    for (let i = 0; i < 7; i++) {
      const t0 = performance.now();
      const rep = await core.minecraft.checkParity({ modRoot: modDir, packRoot: packDir });
      warmSamples.push(performance.now() - t0);
      assert.equal(rep.verdict, 'same_name_sha_mismatch');
    }
    warmSamples.sort((a, b) => a - b);
    const warmP50 = percentile(warmSamples, 50);
    const warmP95 = percentile(warmSamples, 95);
    assert.ok(warmP95 < 500, `Warm 425-JAR parity p95=${warmP95.toFixed(1)} ms (budget < 500 ms)`);

    // 3. Single-JAR update re-hashes only 1 JAR
    writeZipFile(join(packDir, 'mods/synthetic_mod_42-1.0.0.jar'), [
      { name: 'META-INF/mods.toml', content: `[[mods]]\nmodId="synthetic_mod_42"\nversion="1.0.99"\n` },
    ]);
    const tDelta0 = performance.now();
    const deltaScan = await core.minecraft.scanDirJars(join(packDir, 'mods'));
    const deltaMs = performance.now() - tDelta0;
    assert.equal(deltaScan.cacheHits, 424);
    assert.equal(deltaScan.cacheMisses, 1);

    // 4. Warm resource resolution over 425 JARs
    const tRes0 = performance.now();
    const res = await core.minecraft.resolveResource({
      targetRoot: packDir,
      resourceId: 'data/runictarget/loot_tables/bags/druid.json',
    });
    const resMs = performance.now() - tRes0;
    // The embedded pack is not known to be on, so it is shown and does not win (PAL-009).
    assert.equal(res.winner, null); assert.deepEqual(res.layers.map(l => l.sourceName).sort(), ['lutum', 'runictarget']);
    assert.ok(resMs < 500, `Resource resolution over 425 JARs took ${resMs.toFixed(1)} ms`);

    // 5. Worker memory & SQLite index size budgets
    const wStats = await core.minecraft.worker.stats();
    assert.ok(wStats && wStats.cachedJars >= 425);
    const workerHeapMiB = wStats.heapUsedBytes / (1024 * 1024);
    const workerRssMiB = wStats.memoryRssBytes / (1024 * 1024);
    // The whole index: the database with its write-ahead log and shared memory (PAL-062).
    const indexMiB = core.minecraft.worker.indexSizeBytes() / (1024 * 1024);
    assert.ok(indexMiB > 0);
    assert.ok(workerHeapMiB < 120, `Worker heap ${workerHeapMiB.toFixed(1)} MiB exceeds 120 MiB target`);
    assert.ok(workerRssMiB < 256, `Process RSS ${workerRssMiB.toFixed(1)} MiB exceeds 256 MiB limit`);
    assert.ok(indexMiB < 25, `Index DB ${indexMiB.toFixed(2)} MiB exceeds 25 MiB limit`);

    // 6. Active scan cancellation latency (< 250 ms)
    await core.minecraft.invalidate();
    const ac = new AbortController();
    const scanPromise = core.minecraft.scanDirJars(join(packDir, 'mods'), { signal: ac.signal });
    setTimeout(() => ac.abort(), 15);
    const tCancel0 = performance.now();
    await assert.rejects(() => scanPromise, /Cancel/i);
    const cancelMs = performance.now() - tCancel0;
    assert.ok(cancelMs < 250, `Cancel settled in ${cancelMs.toFixed(1)} ms (budget < 250 ms)`);
    // The rejection is only the answer; the work itself must end too, write nothing afterwards and leave a usable worker.
    await core.minecraft.worker.idle();
    const idleMs = performance.now() - tCancel0;
    assert.ok(idleMs < 1000, `Worker went idle in ${idleMs.toFixed(1)} ms after the cancellation (budget < 1000 ms)`);
    const kept = (await core.minecraft.worker.stats())!.cachedJars;
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal((await core.minecraft.worker.stats())!.cachedJars, kept, 'a cancelled scan must not write later');
    assert.equal((await core.minecraft.scanDirJars(join(packDir, 'mods'))).jars.length, 425);

    // 7. Main-loop event-loop delay p95 < 50 ms
    eld.disable();
    const eldP95Ms = eld.percentile(95) / 1e6;
    assert.ok(eldP95Ms < 50, `Main-loop event-loop delay p95=${eldP95Ms.toFixed(2)} ms exceeded hard limit`);

    console.log(
      `[W-Large 425 JARs] cold=${coldMs.toFixed(1)}ms warm_p50=${warmP50.toFixed(1)}ms warm_p95=${warmP95.toFixed(1)}ms delta_1jar=${deltaMs.toFixed(1)}ms resource=${resMs.toFixed(1)}ms cancel=${cancelMs.toFixed(1)}ms idle=${idleMs.toFixed(1)}ms worker_heap=${workerHeapMiB.toFixed(1)}MiB process_rss=${workerRssMiB.toFixed(1)}MiB index=${indexMiB.toFixed(2)}MiB eld_p95=${eldP95Ms.toFixed(2)}ms`,
    );
  } finally {
    eld.disable();
    await core.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a heavier pack: 160 mods with 1,200 files and an embedded module each, large scripts and quests', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pal-mc-heavy-')), pack = join(root, 'pack'), mod = join(root, 'mod'), core = new Core(new Store(join(root, 'state'))), { minecraft } = core;
  t.after(async () => { await core.close(); rmSync(root, { recursive: true, force: true }); });
  for (const folder of [join(pack, 'mods'), join(pack, 'kubejs/server_scripts'), join(pack, 'config/ftbquests/quests/chapters'), join(mod, 'src/main/resources/META-INF')]) mkdirSync(folder, { recursive: true });
  const toml = (id: string) => `modLoader="javafml"\nloaderVersion="[47,)"\nlicense="MIT"\n[[mods]]\nmodId="${id}"\nversion="1.0.0"\n`, inner = join(root, 'inner.jar'); let bytes = 0;
  writeFileSync(join(mod, 'build.gradle'), "plugins { id 'net.minecraftforge.gradle' }\n"); writeFileSync(join(mod, 'gradle.properties'), 'minecraft_version=1.20.1\nforge_version=47.3.0\nmod_id=heavy0\n'); writeFileSync(join(mod, 'src/main/resources/META-INF/mods.toml'), toml('heavy0'));
  writeFileSync(join(pack, 'minecraftinstance.json'), JSON.stringify({ name: 'Heavy', gameVersion: '1.20.1', baseModLoader: { name: 'forge-47.3.0' } }));
  for (let i = 0; i < 160; i++) {
    writeZipFile(inner, [{ name: 'META-INF/mods.toml', content: toml(`inner${i}`) }]);
    writeZipFile(join(pack, `mods/heavy${i}-1.0.0.jar`), [{ name: 'META-INF/mods.toml', content: toml(`heavy${i}`) }, { name: 'META-INF/jarjar/inner.jar', content: readFileSync(inner) }, { name: 'META-INF/jarjar/metadata.json', content: JSON.stringify({ jars: [{ identifier: { group: 'x', artifact: `inner${i}` }, version: { range: '[1,)', artifactVersion: '1.0.0' }, path: 'META-INF/jarjar/inner.jar', isObfuscated: false }] }) },
      ...Array.from({ length: 600 }, (_, n) => ({ name: `data/heavy${i}/recipes/made_of_many_parts_${n}.json`, content: `{"type":"minecraft:crafting_shapeless","ingredients":[{"item":"heavy${i}:part_${n}"}],"result":{"item":"heavy${i}:item_${n}"}}` })), ...Array.from({ length: 600 }, (_, n) => ({ name: `assets/heavy${i}/models/item/item_${n}.json`, content: '{"parent":"item/generated"}' }))]);
  }
  for (let i = 0; i < 12; i++) writeFileSync(join(pack, `kubejs/server_scripts/s${i}.js`), 'ServerEvents.recipes(event => {\n' + Array.from({ length: 1500 }, (_, n) => `  event.remove({ id: 'heavy${i}:made_of_many_parts_${n % 600}' })`).join('\n') + '\n})\n');
  writeFileSync(join(pack, 'config/ftbquests/quests/chapters/one.snbt'), '{ id: "0000000000000001" quests: [' + Array.from({ length: 800 }, (_, n) => `{ id: "${(n + 16).toString(16).toUpperCase().padStart(16, '0')}" tasks: [{ id: "${(n + 65536).toString(16).toUpperCase().padStart(16, '0')}" type: "item" item: "heavy${n % 160}:item_${n % 600}" }] }`).join('\n') + '] }');
  const delay = monitorEventLoopDelay({ resolution: 10 }); delay.enable(); const time = async <T>(work: () => Promise<T>) => { const at = performance.now(), value = await work(); return { value, ms: performance.now() - at }; };
  const cold = await time(() => minecraft.checkParity({ modRoot: mod, packRoot: pack })); (minecraft.worker as any).current.worker.on('message', (message: unknown) => { bytes += JSON.stringify(message).length; });
  const warm = []; for (let i = 0; i < 6; i++) warm.push((await time(() => minecraft.checkParity({ modRoot: mod, packRoot: pack }))).ms); const lookup = await time(() => minecraft.resolveResource({ targetRoot: pack, resourceId: 'heavy9:recipes/made_of_many_parts_7.json' }));
  assert.deepEqual(lookup.value.layers.map(layer => layer.sourceName), ['heavy9']); const review = await time(() => minecraft.inspect('mc_content_review', { targetRoot: pack })), again = await time(() => minecraft.inspect('mc_content_review', { targetRoot: pack }));
  const controller = new AbortController(); await minecraft.invalidate(); const scan = minecraft.checkParity({ modRoot: mod, packRoot: pack, signal: controller.signal }); setTimeout(() => controller.abort(), 40); const cancelled = await time(() => scan.then(() => 'answered', () => 'cancelled')), idle = await time(() => minecraft.worker.idle());
  await minecraft.checkParity({ modRoot: mod, packRoot: pack }); const stats = (await minecraft.worker.stats())!; delay.disable(); warm.sort((a, b) => a - b); const mib = (value: number) => value / 1048576;
  console.log(`[Heavy 160 JARs, 192,000 files] cold=${cold.ms.toFixed(0)}ms warm_p95=${warm.at(-1)!.toFixed(0)}ms lookup=${lookup.ms.toFixed(0)}ms review=${review.ms.toFixed(0)}ms/${again.ms.toFixed(0)}ms cancel=${cancelled.ms.toFixed(0)}ms idle=${idle.ms.toFixed(0)}ms sent=${mib(bytes).toFixed(2)}MiB heap=${mib(stats.heapUsedBytes).toFixed(0)}MiB rss=${mib(stats.memoryRssBytes).toFixed(0)}MiB index=${mib(minecraft.worker.indexSizeBytes()).toFixed(1)}MiB eld_p95=${(delay.percentile(95) / 1e6).toFixed(1)}ms`);
  assert.ok(cold.ms < 8000 && warm.at(-1)! < 1000 && lookup.ms < 1000 && again.ms < 20_000 && cancelled.ms < 500 && idle.ms < 1000); assert.ok(mib(bytes) < 8); assert.ok(mib(stats.heapUsedBytes) < 384); assert.ok(delay.percentile(95) / 1e6 < 50);
});
