/** Compiles tests/fixtures/java into tests/fixtures/minecraft-classes.json, so tests read real class files without a JDK. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('../tests/fixtures/java/', import.meta.url).pathname, output = mkdtempSync(join(tmpdir(), 'pal-classes-'));
const files = (folder: string, end: string): string[] => readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith(end)).sort().map(name => join(folder, name));
try {
  const classes: Record<string, Record<string, string>> = {}, built: string[] = [];
  for (const group of ['stubs', 'townstead', 'addon', 'sides', 'keys']) {
    const target = join(output, group);
    execFileSync('javac', ['--release', '17', '-g:source,lines', '-proc:none', '-d', target, ...(built.length ? ['-cp', built.join(':')] : []), ...files(join(root, group), '.java')], { stdio: 'inherit' }); built.push(target);
    if (group !== 'stubs') classes[group] = Object.fromEntries(files(target, '.class').map(file => [file.slice(target.length + 1), readFileSync(file).toString('base64')]));
  }
  writeFileSync(new URL('../tests/fixtures/minecraft-classes.json', import.meta.url), JSON.stringify(classes, null, 1) + '\n');
  console.log(Object.entries(classes).map(([group, list]) => `${group}: ${Object.keys(list).length} classes`).join('\n'));
} finally { rmSync(output, { recursive: true, force: true }); }
