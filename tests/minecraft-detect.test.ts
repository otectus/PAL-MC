import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectMinecraftTarget, inspectJarMetadata } from '../broker/minecraft/detect.ts';
import { listZipEntries, readZipEntry, ZipSecurityError } from '../broker/minecraft/zip-reader.ts';
import { targetIdentitySchema } from '../broker/minecraft/types.ts';
import { writeZipFile } from './fixtures/minecraft-zip.ts';

function makeTmp(prefix = 'pal-mc-detect-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('T-04: detects Forge 1.20.1, NeoForge 1.21.1, NeoForge 26.x, Fabric, Quilt, and multi-module repos', async () => {
  const root = makeTmp();
  try {
    // 1. Forge 1.20.1
    const forgeDir = join(root, 'forge-mod');
    mkdirSync(join(forgeDir, 'src/main/resources/META-INF'), { recursive: true });
    writeFileSync(join(forgeDir, 'build.gradle'), `plugins { id 'net.minecraftforge.gradle' version '6.0.+' }\njava.toolchain.languageVersion = JavaLanguageVersion.of(17)\n`);
    writeFileSync(join(forgeDir, 'gradle.properties'), `minecraft_version=1.20.1\nforge_version=47.3.0\nmod_id=runicclasses\nmod_version=2.3.1\nmod_name=Runic Classes\n`);
    writeFileSync(join(forgeDir, 'src/main/resources/META-INF/mods.toml'), `modLoader="javafml"\n[[mods]]\nmodId="\${mod_id}"\nversion="\${mod_version}"\ndisplayName="\${mod_name}"\n`);
    const forgeId = await detectMinecraftTarget(forgeDir);
    targetIdentitySchema.parse(forgeId);
    assert.equal(forgeId.kind, 'mod_repo');
    assert.equal(forgeId.loader, 'forge');
    assert.equal(forgeId.mcVersion, '1.20.1');
    assert.equal(forgeId.loaderVersion, '47.3.0');
    assert.equal(forgeId.modId, 'runicclasses');
    assert.equal(forgeId.version, '2.3.1');
    assert.equal(forgeId.javaVersion, 17);
    assert.equal(forgeId.confidence, 'verified');

    // 2. NeoForge 1.21.1
    const neoDir = join(root, 'neoforge-121');
    mkdirSync(join(neoDir, 'src/main/resources/META-INF'), { recursive: true });
    writeFileSync(join(neoDir, 'build.gradle'), `plugins { id 'net.neoforged.moddev' version '2.0.78' }\njava.toolchain.languageVersion = JavaLanguageVersion.of(21)\n`);
    writeFileSync(join(neoDir, 'gradle.properties'), `minecraft_version=1.21.1\nneo_version=21.1.148\nmod_id=runic_nf\nmod_version=3.0.0\n`);
    writeFileSync(join(neoDir, 'src/main/resources/META-INF/neoforge.mods.toml'), `[[mods]]\nmodId="runic_nf"\nversion="\${mod_version}"\ndisplayName="Runic NF"\n`);
    const neoId = await detectMinecraftTarget(neoDir);
    assert.equal(neoId.kind, 'mod_repo');
    assert.equal(neoId.loader, 'neoforge');
    assert.equal(neoId.mcVersion, '1.21.1');
    assert.equal(neoId.loaderVersion, '21.1.148');
    assert.equal(neoId.javaVersion, 21);

    // 3. NeoForge 26.x
    const neo26Dir = join(root, 'neoforge-26');
    mkdirSync(join(neo26Dir, 'src/main/resources/META-INF'), { recursive: true });
    writeFileSync(join(neo26Dir, 'build.gradle.kts'), `plugins { id("net.neoforged.moddev") }\n`);
    writeFileSync(join(neo26Dir, 'gradle.properties'), `minecraft_version=26.1\nneoforge_version=26.1.0-beta\nmod_id=futuremod\njava_version=25\n`);
    writeFileSync(join(neo26Dir, 'src/main/resources/META-INF/neoforge.mods.toml'), `[[mods]]\nmodId="futuremod"\nversion="1.0.0"\n`);
    const neo26Id = await detectMinecraftTarget(neo26Dir);
    assert.equal(neo26Id.kind, 'mod_repo');
    assert.equal(neo26Id.loader, 'neoforge');
    assert.equal(neo26Id.mcVersion, '26.1');
    assert.equal(neo26Id.javaVersion, 25);
    assert.ok(neo26Id.notes.some(n => n.includes('26.1')));

    // 4. Fabric + Quilt
    const fabricDir = join(root, 'fabric-mod');
    mkdirSync(join(fabricDir, 'src/main/resources'), { recursive: true });
    writeFileSync(join(fabricDir, 'build.gradle'), `plugins { id 'fabric-loom' }\n`);
    writeFileSync(join(fabricDir, 'gradle.properties'), `minecraft_version=1.21.1\nloader_version=0.16.9\n`);
    writeFileSync(join(fabricDir, 'src/main/resources/fabric.mod.json'), JSON.stringify({ id: 'fabmod', version: '0.4.2', name: 'Fab Mod' }));
    const fabId = await detectMinecraftTarget(fabricDir);
    assert.equal(fabId.kind, 'mod_repo');
    assert.equal(fabId.loader, 'fabric');
    assert.equal(fabId.modId, 'fabmod');

    const quiltDir = join(root, 'quilt-mod');
    mkdirSync(join(quiltDir, 'src/main/resources'), { recursive: true });
    writeFileSync(join(quiltDir, 'build.gradle'), `plugins { id 'org.quiltmc.loom' }\n`);
    writeFileSync(join(quiltDir, 'src/main/resources/quilt.mod.json'), JSON.stringify({ quilt_loader: { id: 'qmod', version: '1.2.0', metadata: { name: 'Q Mod' } } }));
    const quiltId = await detectMinecraftTarget(quiltDir);
    assert.equal(quiltId.kind, 'mod_repo');
    assert.equal(quiltId.loader, 'quilt');
    assert.equal(quiltId.modId, 'qmod');

    // 5. Multi-module Architectury repo
    const archDir = join(root, 'arch-mod');
    mkdirSync(join(archDir, 'common/src/main/resources'), { recursive: true });
    mkdirSync(join(archDir, 'fabric/src/main/resources'), { recursive: true });
    mkdirSync(join(archDir, 'neoforge/src/main/resources/META-INF'), { recursive: true });
    writeFileSync(join(archDir, 'settings.gradle'), `include 'common', 'fabric', 'neoforge'\n`);
    writeFileSync(join(archDir, 'build.gradle'), `plugins { id 'architectury-plugin' }\n`);
    writeFileSync(join(archDir, 'gradle.properties'), `minecraft_version=1.21.1\nmod_id=multimod\n`);
    writeFileSync(join(archDir, 'fabric/src/main/resources/fabric.mod.json'), JSON.stringify({ id: 'multimod', version: '1.0.0' }));
    writeFileSync(join(archDir, 'neoforge/src/main/resources/META-INF/neoforge.mods.toml'), `[[mods]]\nmodId="multimod"\nversion="1.0.0"\n`);
    const archId = await detectMinecraftTarget(archDir);
    assert.equal(archId.kind, 'mod_repo');
    assert.equal(archId.loader, 'mixed');
    assert.equal(archId.subprojects.length, 2);
    assert.ok(archId.subprojects.some(s => s.loader === 'fabric'));
    assert.ok(archId.subprojects.some(s => s.loader === 'neoforge'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('T-04: detects CurseForge, Prism, Modrinth instances, standalone packs, and .mrpack / CurseForge ZIP archives', async () => {
  const root = makeTmp();
  try {
    // CurseForge instance
    const cfDir = join(root, 'cf-instance');
    mkdirSync(join(cfDir, 'mods'), { recursive: true });
    writeFileSync(join(cfDir, 'minecraftinstance.json'), JSON.stringify({
      name: 'Runecraft RPG Test',
      gameVersion: '1.20.1',
      baseModLoader: { name: 'forge-47.3.0', forgeVersion: '47.3.0' },
      installedAddons: [{ id: 1 }, { id: 2 }],
    }));
    const cfId = await detectMinecraftTarget(cfDir);
    assert.equal(cfId.kind, 'modpack_instance');
    assert.equal(cfId.loader, 'forge');
    assert.equal(cfId.mcVersion, '1.20.1');
    assert.equal(cfId.loaderVersion, '47.3.0');

    // Prism instance
    const prismDir = join(root, 'prism-instance');
    mkdirSync(prismDir, { recursive: true });
    writeFileSync(join(prismDir, 'mmc-pack.json'), JSON.stringify({
      components: [
        { uid: 'net.minecraft', version: '1.21.1' },
        { uid: 'net.neoforged', version: '21.1.148' },
      ],
    }));
    const prismId = await detectMinecraftTarget(prismDir);
    assert.equal(prismId.kind, 'modpack_instance');
    assert.equal(prismId.loader, 'neoforge');
    assert.equal(prismId.mcVersion, '1.21.1');

    // Standalone data pack & resource pack
    const dpDir = join(root, 'my-datapack');
    mkdirSync(join(dpDir, 'data/custom/recipes'), { recursive: true });
    writeFileSync(join(dpDir, 'pack.mcmeta'), `// comment allowed!\n{ "pack": { "pack_format": 15, "description": "Custom DP", } }`);
    const dpId = await detectMinecraftTarget(dpDir);
    assert.equal(dpId.kind, 'data_pack');
    assert.equal(dpId.packFormat, 15);

    const rpDir = join(root, 'my-resourcepack');
    mkdirSync(join(rpDir, 'assets/minecraft/textures'), { recursive: true });
    writeFileSync(join(rpDir, 'pack.mcmeta'), JSON.stringify({ pack: { pack_format: 34, description: 'RP' } }));
    const rpId = await detectMinecraftTarget(rpDir);
    assert.equal(rpId.kind, 'resource_pack');
    assert.equal(rpId.packFormat, 34);

    // .mrpack archive
    const mrpackPath = join(root, 'sample.mrpack');
    writeZipFile(mrpackPath, [
      {
        name: 'modrinth.index.json',
        content: JSON.stringify({
          name: 'Sample Pack',
          versionId: '1.0.0',
          dependencies: { minecraft: '1.21.1', neoforge: '21.1.120' },
          files: [{ path: 'mods/a.jar' }],
        }),
        compress: true,
      },
    ]);
    const mrId = await detectMinecraftTarget(mrpackPath);
    assert.equal(mrId.kind, 'pack_archive');
    assert.equal(mrId.loader, 'neoforge');
    assert.equal(mrId.mcVersion, '1.21.1');

    // CurseForge export .zip
    const cfZip = join(root, 'cf-export.zip');
    writeZipFile(cfZip, [
      {
        name: 'manifest.json',
        content: JSON.stringify({
          name: 'CF Export',
          version: '2.0',
          minecraft: { version: '1.20.1', modLoaders: [{ id: 'forge-47.2.0', primary: true }] },
          files: [{ projectID: 123, fileID: 456 }],
        }),
        compress: true,
      },
    ]);
    const cfZipId = await detectMinecraftTarget(cfZip);
    assert.equal(cfZipId.kind, 'pack_archive');
    assert.equal(cfZipId.loader, 'forge');
    assert.equal(cfZipId.loaderVersion, '47.2.0');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Holdout 3: non-Minecraft folder mentioning Minecraft & Forge in README returns general_folder with zero false positives', async () => {
  const root = makeTmp();
  try {
    writeFileSync(join(root, 'README.md'), `# Tooling\nWe talk about Minecraft, Forge 1.20.1, NeoForge 1.21.1, and datapacks here, but this is a plain TypeScript CLI repo.\n`);
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'minecraft-docs-viewer', version: '1.0.0' }));
    const id = await detectMinecraftTarget(root);
    assert.equal(id.kind, 'general_folder');
    assert.equal(id.loader, 'unknown');
    assert.equal(id.confidence, 'none');
    assert.deepEqual(id.markers, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('T-11 & T-12: zip-reader blocks zip-slip, symlinks, zip bombs, >65536 entries, and tolerates malformed JARs cleanly', async () => {
  const root = makeTmp();
  try {
    // 1. Zip-slip (`../evil.txt`)
    const slipJar = join(root, 'slip.jar');
    writeZipFile(slipJar, [{ name: '../evil.txt', content: 'pwn' }]);
    await assert.rejects(() => listZipEntries(slipJar), (err: any) => err instanceof ZipSecurityError && err.code === 'zip_slip');

    // 2. Unix symlink entry
    const symJar = join(root, 'symlink.jar');
    writeZipFile(symJar, [{ name: 'META-INF/mods.toml', content: '/etc/passwd', externalAttr: (0o120777 << 16) >>> 0, versionMadeBy: (3 << 8) | 20 }]);
    await assert.rejects(() => listZipEntries(symJar), (err: any) => err instanceof ZipSecurityError && err.code === 'symlink_entry');

    // 3. Zip bomb (>100:1 compression ratio — 300 KiB of zeros compresses to ~300 bytes -> ~1000:1)
    const bombJar = join(root, 'bomb.jar');
    writeZipFile(bombJar, [{ name: 'data/bomb.json', content: Buffer.alloc(300 * 1024, 0x30), compress: true, spoofUncompressedSize: 1024 }]);
    await assert.rejects(() => readZipEntry(bombJar, 'data/bomb.json'), (err: any) => err instanceof ZipSecurityError && err.code === 'inflate_ratio_exceeded');

    // 4. Member exceeding 2 MiB hard cap
    const bigJar = join(root, 'big.jar');
    writeZipFile(bigJar, [{ name: 'assets/huge.bin', content: Buffer.alloc(2 * 1024 * 1024 + 128, 0x41), compress: false }]);
    await assert.rejects(() => readZipEntry(bigJar, 'assets/huge.bin'), (err: any) => err instanceof ZipSecurityError && err.code === 'member_too_large');

    // 5. ZIP64 >65,536 entry count bomb
    const manyJar = join(root, 'many.jar');
    writeZipFile(manyJar, [{ name: 'a.txt', content: 'x' }], { spoofEntryCount: 70_000 });
    await assert.rejects(() => listZipEntries(manyJar), (err: any) => err instanceof ZipSecurityError && err.code === 'too_many_entries');

    // 6. Malformed/truncated JAR gracefully degrades in inspectJarMetadata without crashing
    const corruptJar = join(root, 'corrupt.jar');
    writeFileSync(corruptJar, 'NOT_A_ZIP_HEADER_AT_ALL');
    const meta = await inspectJarMetadata(corruptJar);
    assert.ok(meta.sha256.length === 64);
    assert.ok(meta.zipError && meta.zipError.includes('invalid_zip'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
