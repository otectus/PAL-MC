import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Core } from '../broker/core.ts';
import { isolation } from '../broker/execution/runner.ts';
import { Store } from '../broker/store.ts';
import { parityReportSchema } from '../broker/minecraft/types.ts';
import { writeZipFile } from './fixtures/minecraft-zip.ts';

/** Git state is only read inside a sandbox. Where none can be made, the report says so and claims nothing. */
const gitReadable = (await isolation()).available;

function makeTmp(prefix = 'pal-mc-parity-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeJar(jarPath: string, modId: string, version: string, payload = 'v1', loader: 'forge' | 'neoforge' = 'forge') {
  const tomlName = loader === 'neoforge' ? 'META-INF/neoforge.mods.toml' : 'META-INF/mods.toml';
  writeZipFile(jarPath, [
    { name: 'META-INF/MANIFEST.MF', content: `Manifest-Version: 1.0\nImplementation-Version: ${version}\n` },
    { name: tomlName, content: `modLoader="javafml"\n[[mods]]\nmodId="${modId}"\nversion="\${file.jarVersion}"\ndisplayName="${modId}"\n` },
    { name: `data/${modId}/marker.txt`, content: payload },
  ]);
}

function initGit(dir: string) {
  execFileSync('git', ['-C', dir, 'init', '-b', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' });
}

test('T-01 & T-06 & T-07: parity detects same_name_sha_mismatch, exact_match_renamed, stale .sha256 sidecar, auxiliary JARs, stray test JARs, dirty git, log age, and testedSha staleness', async () => {
  const root = makeTmp();
  const stateDir = join(root, 'state');
  const modDir = join(root, 'modA');
  const packDir = join(root, 'pack');
  mkdirSync(join(modDir, 'src/main/resources/META-INF'), { recursive: true });
  mkdirSync(join(modDir, 'build/libs'), { recursive: true });
  mkdirSync(join(packDir, 'mods'), { recursive: true });
  mkdirSync(join(packDir, 'logs'), { recursive: true });

  writeFileSync(join(modDir, 'build.gradle'), `plugins { id 'net.minecraftforge.gradle' }\n`);
  writeFileSync(join(modDir, 'gradle.properties'), `minecraft_version=1.20.1\nforge_version=47.3.0\nmod_id=moda\nmod_version=1.0.0\n`);
  writeFileSync(join(modDir, 'src/main/resources/META-INF/mods.toml'), `[[mods]]\nmodId="moda"\nversion="1.0.0"\n`);
  writeFileSync(join(modDir, '.gitignore'), `build/\n`);
  initGit(modDir);

  // Built primary JAR + newer auxiliary JARs + stale .sha256 sidecar
  const builtJar = join(modDir, 'build/libs/modA-1.0.0.jar');
  const installedJar = join(packDir, 'mods/modA-1.0.0.jar');
  makeJar(builtJar, 'moda', '1.0.0', 'built-bytes-v2');
  makeJar(installedJar, 'moda', '1.0.0', 'installed-bytes-v1');

  // Auxiliary JARs newer than primary JAR must be excluded from primary builtArtifacts
  makeJar(join(modDir, 'build/libs/modA-1.0.0-smoketest.jar'), 'moda', '1.0.0', 'smoke');
  makeJar(join(modDir, 'build/libs/modA-1.0.0-api.jar'), 'moda', '1.0.0', 'api');

  // Stray scratch/repro JAR in pack mods/ (T-06)
  makeJar(join(packDir, 'mods/repro-test.jar'), 'repro', '0.0.1', 'repro');

  // Stale .sha256 sidecar next to builtJar matching old/fake hash
  writeFileSync(`${builtJar}.sha256`, `${'a'.repeat(64)}  modA-1.0.0.jar\n`);

  // latest.log older than mods/
  const logPath = join(packDir, 'logs/latest.log');
  writeFileSync(logPath, '[main/INFO] Loaded mod moda@1.0.0\n');
  const past = new Date(Date.now() - 120_000);
  utimesSync(logPath, past, past);

  const store = new Store(stateDir);
  const core = new Core(store);
  try {
    // (a) Clean git + same filename + different SHA-256 -> same_name_sha_mismatch + staleSidecar + strayModJars + auxiliaryArtifacts
    const rep1 = await core.rpc('mc.parity', { modRoot: modDir, packRoot: packDir });
    parityReportSchema.parse(rep1);
    assert.equal(rep1.verdict, 'same_name_sha_mismatch');
    assert.equal(rep1.builtArtifacts.length, 1);
    assert.equal(rep1.builtArtifacts[0].staleSidecar, true);
    assert.equal(rep1.auxiliaryArtifacts.length, 2);
    assert.equal(rep1.strayModJars.length, 1);
    assert.equal(rep1.strayModJars[0].fileName, 'repro-test.jar');
    assert.equal(rep1.logCorrelation.status, 'log_older_than_mods_dir');

    // (b) Dirty git working tree after build -> mismatch_and_unbuilt_source
    writeFileSync(join(modDir, 'src/main/resources/extra.txt'), 'uncommitted change');
    const repDirty = await core.rpc('mc.parity', { modRoot: modDir, packRoot: packDir });
    if (gitReadable) {
      assert.equal(repDirty.verdict, 'mismatch_and_unbuilt_source');
      assert.equal(repDirty.gitDirty, true);
      assert.ok(repDirty.notes.some((n: string) => n.includes('uncommitted')));
    } else {
      assert.equal(repDirty.verdict, 'same_name_sha_mismatch'); assert.ok(!repDirty.gitDirty);
      assert.ok(repDirty.notes.some((n: string) => n.includes('Git state was not checked')), JSON.stringify(repDirty.notes));
    }

    // (c) Exact match renamed (MCACorpses +1.20.1 vs -1.20.1 pattern)
    const modB = join(root, 'modB');
    mkdirSync(join(modB, 'src/main/resources/META-INF'), { recursive: true });
    mkdirSync(join(modB, 'build/libs'), { recursive: true });
    writeFileSync(join(modB, 'build.gradle'), `plugins { id 'net.minecraftforge.gradle' }\n`);
    writeFileSync(join(modB, 'src/main/resources/META-INF/mods.toml'), `[[mods]]\nmodId="modb"\nversion="0.1.3"\n`);
    makeJar(join(modB, 'build/libs/modB-0.1.3+1.20.1.jar'), 'modb', '0.1.3', 'same-content');
    makeJar(join(packDir, 'mods/modB-0.1.3-1.20.1.jar'), 'modb', '0.1.3', 'same-content');
    const repRenamed = await core.rpc('mc.parity', { modRoot: modB, packRoot: packDir });
    assert.equal(repRenamed.verdict, 'exact_match_renamed');

    // (d) T-07: testedSha256 staleness when JAR bytes change under identical filename
    const shaBefore = repRenamed.installedArtifacts[0].sha256;
    const repFresh = await core.rpc('mc.parity', { modRoot: modB, packRoot: packDir, testedSha256: shaBefore });
    assert.equal(repFresh.staleAgainstTestedSha, false);

    makeJar(join(packDir, 'mods/modB-0.1.3-1.20.1.jar'), 'modb', '0.1.3', 'mutated-content-v2');
    const repStale = await core.rpc('mc.parity', { modRoot: modB, packRoot: packDir, testedSha256: shaBefore });
    assert.equal(repStale.staleAgainstTestedSha, true);
    assert.equal(repStale.verdict, 'same_name_sha_mismatch');

    // (e) Duplicate modId in pack mods/
    makeJar(join(packDir, 'mods/modB-copy.jar'), 'modb', '0.1.3', 'dup-copy');
    const repDup = await core.rpc('mc.parity', { modRoot: modB, packRoot: packDir });
    assert.equal(repDup.verdict, 'duplicate_mod_id');
  } finally {
    await core.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('T-03 & T-13 (Holdout 1): branch switch flips Forge 1.20.1 -> NeoForge 1.21.1 immediately and handles 27 optional dependencies without errors', async () => {
  const root = makeTmp();
  const stateDir = join(root, 'state');
  const modDir = join(root, 'dualmod');
  const packDir = join(root, 'pack');
  mkdirSync(join(modDir, 'src/main/resources/META-INF'), { recursive: true });
  mkdirSync(join(modDir, 'build/libs'), { recursive: true });
  mkdirSync(join(packDir, 'mods'), { recursive: true });

  // Build 27 optional deps (Holdout 1 / AllTheSculk pattern) + townstead (T-03)
  const optDepsToml = ['townstead', ...Array.from({ length: 26 }, (_, i) => `optmod_${i + 1}`)]
    .map(id => `[[dependencies.dualmod]]\nmodId="${id}"\nmandatory=false\nversionRange="[0,)"\n`)
    .join('\n');

  writeFileSync(join(modDir, 'build.gradle'), `plugins { id 'net.minecraftforge.gradle' }\njava.toolchain.languageVersion = JavaLanguageVersion.of(17)\n`);
  writeFileSync(join(modDir, 'gradle.properties'), `minecraft_version=1.20.1\nforge_version=47.3.0\nmod_id=dualmod\nmod_version=1.0.0\n`);
  writeFileSync(join(modDir, 'src/main/resources/META-INF/mods.toml'), `[[mods]]\nmodId="dualmod"\nversion="1.0.0"\n${optDepsToml}`);
  writeFileSync(join(modDir, '.gitignore'), `build/\n`);
  initGit(modDir);

  // Create NeoForge 1.21.1 branch
  execFileSync('git', ['-C', modDir, 'checkout', '-b', 'neoforge-1.21.1'], { stdio: 'ignore' });
  rmSync(join(modDir, 'src/main/resources/META-INF/mods.toml'));
  writeFileSync(join(modDir, 'build.gradle'), `plugins { id 'net.neoforged.moddev' }\njava.toolchain.languageVersion = JavaLanguageVersion.of(21)\n`);
  writeFileSync(join(modDir, 'gradle.properties'), `minecraft_version=1.21.1\nneo_version=21.1.148\nmod_id=dualmod\nmod_version=2.0.0\n`);
  writeFileSync(join(modDir, 'src/main/resources/META-INF/neoforge.mods.toml'), `[[mods]]\nmodId="dualmod"\nversion="2.0.0"\n[[dependencies.dualmod]]\nmodId="townstead"\ntype="optional"\n`);
  execFileSync('git', ['-C', modDir, 'add', '-A'], { stdio: 'ignore' });
  execFileSync('git', ['-C', modDir, 'commit', '-m', 'neoforge 1.21.1'], { stdio: 'ignore' });

  // Switch back to Forge 1.20.1 main branch first
  execFileSync('git', ['-C', modDir, 'checkout', 'main'], { stdio: 'ignore' });
  makeJar(join(modDir, 'build/libs/dualmod-1.0.0.jar'), 'dualmod', '1.0.0', 'forge-jar', 'forge');
  makeJar(join(packDir, 'mods/dualmod-1.0.0.jar'), 'dualmod', '1.0.0', 'forge-jar', 'forge');
  makeJar(join(packDir, 'mods/optmod_1-1.0.jar'), 'optmod_1', '1.0', 'present', 'forge');

  const store = new Store(stateDir);
  const core = new Core(store);
  try {
    const idForge = await core.rpc('mc.detect', { path: modDir });
    assert.equal(idForge.loader, 'forge');
    assert.equal(idForge.mcVersion, '1.20.1');
    assert.equal(idForge.javaVersion, 17);
    assert.equal(idForge.optionalDeps?.length, 27);

    const repForge = await core.rpc('mc.parity', { modRoot: modDir, packRoot: packDir });
    assert.equal(repForge.verdict, 'exact_match');
    assert.equal(repForge.gitBranch, gitReadable ? 'main' : null);
    assert.equal(repForge.optionalDependencies?.length, 27);
    assert.equal(repForge.optionalDependencies?.find((d: any) => d.modId === 'optmod_1')?.optionalStatus, 'present');
    assert.equal(repForge.optionalDependencies?.find((d: any) => d.modId === 'townstead')?.optionalStatus, 'absent');

    // Switch git branch to neoforge-1.21.1 -> must invalidate immediately on the very next call!
    execFileSync('git', ['-C', modDir, 'checkout', 'neoforge-1.21.1'], { stdio: 'ignore' });
    const idNeo = await core.rpc('mc.detect', { path: modDir });
    assert.equal(idNeo.loader, 'neoforge');
    assert.equal(idNeo.mcVersion, '1.21.1');
    assert.equal(idNeo.javaVersion, 21);

    const repNeo = await core.rpc('mc.parity', { modRoot: modDir, packRoot: packDir });
    assert.equal(repNeo.gitBranch, gitReadable ? 'neoforge-1.21.1' : null);
    assert.equal(repNeo.optionalDependencies?.find((d: any) => d.modId === 'townstead')?.optionalStatus, 'absent');
  } finally {
    await core.close();
    rmSync(root, { recursive: true, force: true });
  }
});
