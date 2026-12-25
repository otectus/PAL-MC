// PAL-054: Java and Kotlin in the code index, and an answer that says when the project was not read as a whole.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseSource, type Parsed } from '../broker/code-context/languages.ts';
import { sourceSetOf } from '../broker/code-context/service.ts';
import { Core } from '../broker/core.ts';
import { Store } from '../broker/store.ts';

const names = (parsed: Parsed | undefined) => parsed!.symbols.map(symbol => `${symbol.kind} ${symbol.container ? symbol.container + '.' : ''}${symbol.name} ${symbol.line}-${symbol.endLine}`);
const calls = (parsed: Parsed | undefined) => parsed!.calls.map(call => `${call.how} ${call.receiver ? call.receiver + '.' : ''}${call.name} ${call.line} in ${call.symbol === undefined ? '' : parsed!.symbols[call.symbol!]?.name}`);
const imports = (parsed: Parsed | undefined) => parsed!.imports.map(item => `${item.module} as ${item.names[0].local}`);

test('PAL-054 Java declarations, imports, supertypes and calls, each with where it belongs', () => {
  const java = parseSource('src/main/java/demo/Altar.java', `package demo.block;
import java.util.List;
import static demo.Registry.*;
import net.minecraft.world.level.block.Block;

/** An altar. */
@Mod.EventBusSubscriber(modid = "demo", bus = Bus.MOD)
public class Altar extends Block implements Ticking<Altar> {
    public static final String ID = "demo:altar";
    private final Map<String, List<Integer>> charges = new HashMap<>();
    public Altar(Properties properties) { super(properties); }
    @Override
    public <T extends Thing> List<T> tick(Level level, BlockPos pos) {
        if (level.isClientSide()) { return List.of(); }
        return Helper.collect(level, pos);
    }
    abstract void hook();
    enum Mode { IDLE, ACTIVE(3) { void on() {} }; int cost; Mode() {} }
    record Charge(int amount, String who) { int doubled() { return amount * 2; } }
    interface Listener { void changed(Charge charge); }
}
`);
  assert.deepEqual(names(java), ['class Altar 7-21', 'constant Altar.ID 9-9', 'property Altar.charges 10-10', 'method Altar.Altar 11-11', 'method Altar.tick 12-16', 'method Altar.hook 17-17', 'enum Altar.Mode 18-18', 'constant Mode.IDLE 18-18', 'constant Mode.ACTIVE 18-18', 'method ACTIVE.on 18-18', 'property Mode.cost 18-18', 'method Mode.Mode 18-18', 'class Altar.Charge 19-19', 'method Charge.doubled 19-19', 'type Altar.Listener 20-20', 'method Listener.changed 20-20']);
  assert.deepEqual(imports(java), ['java.util.List as List', 'demo.Registry as *', 'net.minecraft.world.level.block.Block as Block']);
  assert.deepEqual(calls(java), ['extends Block 8 in Altar', 'extends Ticking 8 in Altar', 'call Mod.EventBusSubscriber 7 in Altar', 'new HashMap 10 in charges', 'call level.isClientSide 14 in tick', 'call Helper.collect 15 in tick']);
});

test('PAL-054 Kotlin declarations, an import under another name, and calls with a trailing block', () => {
  const kotlin = parseSource('src/main/kotlin/demo/Pane.kt', `package demo.ui
import androidx.compose.runtime.Composable
import demo.model.Report as Model

/** Shows a report. */
@Composable
internal fun Pane(report: Model, onClose: () -> Unit = {}) {
    val words = "{ not a block"
    Row { Text(report.title) }
}
data class Item(val id: String, val count: Int = 0) : Base(id), Named
object Store {
    private val items = mutableListOf<Item>()
    fun add(item: Item) = items.add(item)
    companion object { const val LIMIT = 4 }
}
enum class Side { CLIENT, SERVER }
fun List<Item>.total(): Int = sumOf { it.count }
`);
  assert.deepEqual(names(kotlin), ['function Pane 6-10', 'class Item 11-11', 'class Store 12-16', 'property Store.items 13-13', 'method Store.add 14-14', 'property Store.LIMIT 15-15', 'enum Side 17-17', 'constant Side.CLIENT 17-17', 'constant Side.SERVER 17-17', 'function total 18-18']);
  assert.deepEqual(imports(kotlin), ['androidx.compose.runtime.Composable as Composable', 'demo.model.Report as Model']);
  assert.ok(calls(kotlin).includes('call Text 9 in Pane') && calls(kotlin).includes('call items.add 14 in add') && calls(kotlin).includes('extends Named 11 in Item'));
});

test('PAL-054 the Gradle module and source set come from the path', () => {
  assert.deepEqual(['src/main/java/a/B.java', 'common/src/main/java/a/B.java', 'mods/core/src/client/kotlin/B.kt', 'src/B.java', 'src/main/resources/x.json'].map(sourceSetOf), [':main', 'common:main', 'mods:core:client', '', '']);
});

async function fixture(t: any, files: Record<string, string>) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pal jvm-'))), cwd = join(base, 'project'); await mkdir(cwd);
  const put = async (path: string, text: string) => { await mkdir(dirname(join(cwd, path)), { recursive: true }); await writeFile(join(cwd, path), text); };
  for (const [path, text] of Object.entries(files)) await put(path, text);
  const core = new Core(new Store(join(base, 'state')), () => ({ async send() {}, async interrupt() {}, async close() {} }) as any);
  t.after(async () => { await core.close(); await rm(base, { recursive: true, force: true }); });
  core.credentials.update('openai', 'test-key'); const session = await core.create({ provider: 'openai', model: 'm', cwd, trusted: true, title: 'Mod' } as any);
  await core.rpc('code.configure', { sessionId: session.id, enabled: true });
  const ask = (method: string, more = {}): Promise<any> => core.rpc('code.' + method, { sessionId: session.id, ...more });
  return { core, cwd, put, ask, look: async () => { (core.code as any).looked.clear(); await core.code.refresh(cwd); }, files: () => [...core.code.index.files(cwd).keys()].sort() };
}
const altar = (body: string) => `package demo;\npublic class Altar { ${body} }\n`;

test('PAL-054 a class and who uses it are found across the source sets of a mod', async t => {
  const f = await fixture(t, { 'common/src/main/java/demo/Altar.java': altar('static void ignite() {}'), 'common/src/client/java/demo/View.java': 'package demo;\nclass View { void draw() { Altar.ignite(); } }\n', 'common/src/gametest/kotlin/demo/AltarTest.kt': 'package demo\nfun lights() { Altar.ignite() }\n' });
  await f.look(); const found = (await f.ask('find', { query: 'Altar ignite' })).results; assert.equal(found[0].sourceSet, 'common:main'); assert.equal(found.partial, undefined);
  const around = JSON.stringify(await f.ask('around', { name: 'Altar.ignite' })); assert.match(around, /common:client/); assert.match(around, /AltarTest\.kt/);
});

test('PAL-054 a folder that cannot be read keeps what was known, and every answer says so', { skip: process.getuid?.() === 0 }, async t => {
  const f = await fixture(t, { 'src/main/java/a/Kept.java': 'package a; class Kept {}', 'src/main/java/b/Gone.java': 'package b; class Gone {}', 'src/main/java/c/Stays.java': 'package c; class Stays {}' });
  await f.look(); assert.equal(f.files().length, 3); assert.equal((await f.ask('status')).partial, '');
  const closed = join(f.cwd, 'src/main/java/a'); await chmod(closed, 0); t.after(() => chmod(closed, 0o700).catch(() => {})); await rm(join(f.cwd, 'src/main/java/b'), { recursive: true });
  await f.look(); assert.deepEqual(f.files(), ['src/main/java/a/Kept.java', 'src/main/java/c/Stays.java']);
  assert.match((await f.ask('status')).partial, /1 folder could not be read/);
  const answer = await f.ask('find', { query: 'Kept' }); assert.match(answer.partial, /could not be read/); assert.match(answer.results[0].unread, /cannot be read now/);
  await chmod(closed, 0o700); await rm(closed, { recursive: true }); await f.look(); assert.deepEqual(f.files(), ['src/main/java/c/Stays.java']); assert.equal((await f.ask('status')).partial, '');
});

test('PAL-054 a project with more files than are read says so, and forgets none it did not reach', async t => {
  const f = await fixture(t, Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`src/main/java/p/C${String(i).padStart(2, '0')}.java`, `package p; class C${i} {}`])));
  await f.look(); assert.equal(f.files().length, 12); f.core.code.limits.files = 5; await f.look();
  assert.equal(f.files().length, 12); assert.match((await f.ask('status')).partial, /more than 5 source files/); assert.match((await f.ask('find', { query: 'C1' })).partial, /more than 5/);
  await rm(join(f.cwd, 'src/main/java/p/C11.java')); await f.look(); assert.equal(f.files().length, 11, 'one that is really gone is forgotten all the same');
});

test('PAL-054 an edit that keeps the size and the time of a file is still seen in an answer', async t => {
  const f = await fixture(t, { 'src/main/java/demo/Altar.java': altar('void alpha() {}') }), path = join(f.cwd, 'src/main/java/demo/Altar.java'); await f.look(); const before = await stat(path);
  await writeFile(path, altar('void omega() {}')); await utimes(path, before.atime, before.mtime); assert.equal((await stat(path)).size, before.size);
  const signatures = JSON.stringify((await f.ask('find', { query: 'Altar' })).results); assert.doesNotMatch(signatures, /alpha/);
  assert.equal((await f.ask('find', { query: 'omega' })).results[0].name, 'omega'); assert.ok(!(await f.ask('find', { query: 'alpha' })).results.some((row: any) => row.name === 'alpha'));
});
