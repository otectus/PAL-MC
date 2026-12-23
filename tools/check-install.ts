/**
 * Checks that an installed PAL for Minecraft tree is complete against the source it was built from.
 *   python3 tools/install-user.py --prefix /tmp/pal-mc-stage
 *   node tools/check-install.ts /tmp/pal-mc-stage [expected-commit]
 */
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [prefixArgument, expectedCommit] = process.argv.slice(2);
if (!prefixArgument) { console.error('Usage: check-install.ts <prefix> [expected-commit]'); process.exit(2); }
const prefix = resolve(prefixArgument), root = fileURLToPath(new URL('..', import.meta.url)), share = join(prefix, 'share/pal-mc');
const tracked = (dir: string) => execFileSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', dir], { encoding: 'utf8' }).split('\0').filter(file => file && existsSync(join(root, file)));
const problems: string[] = [];
const need = (path: string, what: string) => { if (!existsSync(path)) problems.push(`missing ${what}: ${path.slice(prefix.length + 1)}`); };
const executable = (path: string) => { need(path, 'program'); try { accessSync(path, constants.X_OK); } catch { if (existsSync(path)) problems.push(`not executable: ${path.slice(prefix.length + 1)}`); } };

for (const dir of ['broker', 'qml', 'assets', 'shell']) for (const file of tracked(dir)) {
  const installed = join(share, file);
  need(installed, dir + ' file');
  if (existsSync(installed) && (!statSync(installed).isFile() || !readFileSync(installed).equals(readFileSync(join(root, file))))) problems.push(`differs from source: share/pal-mc/${file}`);
}
executable(join(share, 'broker/graph-memory/adapters/fish/pal-memory-emitter.py'));
executable(join(share, 'broker/graph-memory/adapters/editor/pal-memory-editor.py'));
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
for (const name of Object.keys(manifest.dependencies || {})) need(join(share, 'node_modules', name, 'package.json'), 'runtime package');
for (const module of ['pal-peercred.node', 'pal-telemetry.node']) need(join(share, 'native', module), 'native module');
executable(join(share, 'native', 'pal-workspacefs'));
executable(join(share, 'native', 'pal-terminal'));
executable(join(share, 'native', 'pal-report'));
for (const program of ['bin/pal-mc', 'lib/pal-mc/pal-mc']) executable(join(prefix, program));
need(join(prefix, 'share/applications/io.github.otectus.PALForMC.desktop'), 'desktop entry');
need(join(prefix, 'lib/systemd/user/pal-mc-broker.service'), 'user service unit');
const buildInfo = join(share, 'build-info.json');
need(buildInfo, 'build identity');
if (existsSync(buildInfo)) {
  const identity = JSON.parse(readFileSync(buildInfo, 'utf8'));
  if (identity.version !== manifest.version) problems.push(`build identity names version ${identity.version}, source is ${manifest.version}`);
  if (expectedCommit && identity.commit !== expectedCommit) problems.push(`build identity names commit ${identity.commit}, expected ${expectedCommit}`);
  if (identity.dirty) problems.push('build identity says the source tree was modified when it was built');
}
console.log(JSON.stringify({ prefix, checked: 'broker, qml, assets, shell, node_modules, native, programs, desktop entry, service unit, build identity', problems }, null, 1));
if (problems.length) process.exitCode = 1;
