/** The gate that keeps the phone's protocol and the phone app itself in every check: PAL-062. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const from = resolve('protocol/mobile/v1'), files = ['CONTRACT.json', 'client.schema.json'];
const check = (folder: string) => spawnSync(process.execPath, ['tools/mobile-contract.ts', '--check', '--in', folder], { encoding: 'utf8' });

test('PAL-062: a stale generated schema or an undocumented operation fails the check, and the files kept here pass it', t => {
  const folder = mkdtempSync(join(tmpdir(), 'pal contract ')); t.after(() => rmSync(folder, { recursive: true, force: true })); for (const name of files) copyFileSync(join(from, name), join(folder, name));
  assert.equal(check(folder).status, 0, check(folder).stderr);
  const schema = readFileSync(join(folder, 'client.schema.json'), 'utf8'); writeFileSync(join(folder, 'client.schema.json'), schema.replace('"mc.run"', '"mc.ran"')); const stale = check(folder); assert.notEqual(stale.status, 0); assert.match(stale.stderr, /Mobile JSON Schema is stale/);
  assert.equal(readFileSync(join(folder, 'client.schema.json'), 'utf8').includes('"mc.ran"'), true, 'a check writes nothing'); writeFileSync(join(folder, 'client.schema.json'), schema);
  const contract = JSON.parse(readFileSync(join(folder, 'CONTRACT.json'), 'utf8')); delete contract.operations['mc.run']; writeFileSync(join(folder, 'CONTRACT.json'), JSON.stringify(contract)); assert.match(check(folder).stderr, /CONTRACT\.json is out of date.*mc\.run/);
});

test('PAL-062: a change to the phone app alone starts the checks, which build and test it and are required', () => {
  const text = readFileSync('.github/workflows/desktop-check.yml', 'utf8'), ignored = [...text.matchAll(/paths-ignore: \[([^\]]*)\]/g)].map(match => match[1]);
  assert.equal(ignored.length, 2); for (const list of ignored) assert.doesNotMatch(list, /mobile|protocol|broker|tools/);
  const jobs = [...text.matchAll(/^ {2}([a-z]+):\n {4}(?:#.*\n {4})?name:/gm)].map(match => match[1]), needs = text.match(/needs: \[([^\]]*)\]/)![1].split(', '); assert.deepEqual(jobs.filter(name => name !== 'desktop').sort(), [...needs].sort());
  const mobile = text.slice(text.indexOf('\n  mobile:'), text.indexOf('\n  desktop:')); for (const part of ['mobile-contract.ts --check', ':core:protocol:test', ':app:testDebugUnitTest', ':app:assembleDebug', ':app:assembleDev']) assert.ok(mobile.includes(part), part);
  for (const name of needs) assert.ok(text.includes(`test "$${name.toUpperCase()}" = success`), name);
  // Reports are written by the ordinary user the tests run as, so that user makes their folders.
  assert.equal([...text.matchAll(/^\s+mkdir -p reports-(?!mobile)/gm)].length, 0);
});
