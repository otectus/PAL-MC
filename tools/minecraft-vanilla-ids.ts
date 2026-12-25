/**
 * Writes broker/minecraft/content/vanilla-ids.json: which item, item tag and block tag IDs each game version has.
 * Give it `version=path/to/client.jar` pairs from a local game installation. Only names are kept, never game files.
 *
 *   node tools/minecraft-vanilla-ids.ts 1.20.1=/path/1.20.1.jar 1.21.1=/path/1.21.1.jar
 */
import { writeFileSync } from 'node:fs';
import { listZipEntries, readZipEntry } from '../broker/minecraft/zip-reader.ts';

const out: Record<string, { items: string; itemTags: string; blockTags: string }> = {}, target = new URL('../broker/minecraft/content/vanilla-ids.json', import.meta.url);
for (const pair of process.argv.slice(2)) {
  const at = pair.indexOf('='), version = pair.slice(0, at), jar = pair.slice(at + 1), { entries } = await listZipEntries(jar), names = entries.map(entry => entry.name);
  const below = (pattern: RegExp) => names.flatMap(name => pattern.exec(name)?.[1] || []);
  const lang = JSON.parse((await readZipEntry(jar, 'assets/minecraft/lang/en_us.json')).toString('utf8')) as Record<string, string>, named = new Set(Object.keys(lang).flatMap(key => /^(?:item|block)\.minecraft\.([a-z0-9_]+)$/.exec(key)?.[1] || []));
  // Newer versions keep one definition per item; older ones only have models, which also exist for parts of an item.
  const defined = below(/^assets\/minecraft\/items\/([a-z0-9_]+)\.json$/), items = defined.length ? defined : below(/^assets\/minecraft\/models\/item\/([a-z0-9_]+)\.json$/).filter(id => named.has(id) || /_smithing_template$/.test(id)); // these share one translation
  if (items.length < 1000) throw new Error(`${jar} holds only ${items.length} items; is it a full client JAR?`);
  out[version] = { items: ['air', ...items].sort().join(' '), itemTags: below(/^data\/minecraft\/tags\/items?\/([a-z0-9_/]+)\.json$/).sort().join(' '), blockTags: below(/^data\/minecraft\/tags\/blocks?\/([a-z0-9_/]+)\.json$/).sort().join(' ') };
  console.log(version, items.length, 'items', out[version].itemTags.split(' ').length, 'item tags');
}
writeFileSync(target, JSON.stringify(out, null, 1) + '\n');
