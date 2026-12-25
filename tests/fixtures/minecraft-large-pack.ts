/** minecraft-large-pack.ts MOD PACK: writes a mod project and a pack of 425 small mods for the benchmark. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeZipFile } from './minecraft-zip.ts';

const [modDir, packDir] = process.argv.slice(2) as [string, string];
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
