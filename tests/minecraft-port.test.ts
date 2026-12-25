/** MC-02: two editions of one mod, compared by what they do. */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { AnalysisReport } from '../broker/minecraft/types.ts';
import { minecraftFixture, modsToml, put } from './fixtures/minecraft-project.ts';

const java = 'src/main/java/dev/chores';
const forge = {
  'forge/build.gradle': "plugins { id 'net.minecraftforge.gradle' }\n", 'forge/gradle.properties': 'minecraft_version=1.20.1\nforge_version=47.4.10\n', 'forge/src/main/resources/META-INF/mods.toml': modsToml('chores', '1.0.0'),
  [`forge/${java}/Chores.java`]: `package dev.chores;
import net.minecraftforge.eventbus.api.SubscribeEvent;
import net.minecraftforge.event.entity.living.LivingHurtEvent;
import net.minecraftforge.event.entity.player.PlayerEvent;
import net.minecraftforge.event.TickEvent;
@Mod("chores")
public class Chores {
  public static final DeferredRegister<Item> ITEMS = DeferredRegister.create(ForgeRegistries.ITEMS, "chores");
  public static final RegistryObject<Item> BROOM = ITEMS.register("broom", () -> new Item(new Item.Properties()));
  public static final RegistryObject<Item> BUCKET = ITEMS.register("old_bucket", () -> new Item(new Item.Properties()));
  public Chores() { ITEMS.register(FMLJavaModLoadingContext.get().getModEventBus()); Network.register(); }
  @Mod.EventBusSubscriber(modid = "chores")
  public static class Events {
    @SubscribeEvent public static void onHurt(LivingHurtEvent event) { event.setAmount(1); }
    @SubscribeEvent public static void onSleep(PlayerWakeUpEvent event) { rest(event.getEntity()); }
    @SubscribeEvent public static void onTick(TickEvent.PlayerTickEvent event) { if (event.phase == TickEvent.Phase.END) work(event.player); }
  }
}
`,
  [`forge/${java}/BroomItem.java`]: `package dev.chores;
public class BroomItem extends Item {
  public void charge(ItemStack stack, int value) { stack.getOrCreateTag().putInt("Charge", value); }
  public int charge(ItemStack stack) { return stack.getOrCreateTag().getInt("Charge"); }
  public void owner(ItemStack stack, String name) { stack.getOrCreateTag().putString("OwnerName", name); }
  public String owner(ItemStack stack) { return stack.getOrCreateTag().getString("OwnerName"); }
}
`,
  [`forge/${java}/Network.java`]: `package dev.chores;
public class Network {
  static final SimpleChannel CHANNEL = NetworkRegistry.newSimpleChannel(new ResourceLocation("chores", "main"), () -> "1", "1"::equals, "1"::equals);
  public static void register() { CHANNEL.registerMessage(0, AssignChorePacket.class, AssignChorePacket::encode, AssignChorePacket::decode, AssignChorePacket::handle, Optional.of(NetworkDirection.PLAY_TO_SERVER)); }
}
`,
  [`forge/${java}/AssignChorePacket.java`]: `package dev.chores;
public class AssignChorePacket {
  final int villager; final String chore;
  public AssignChorePacket(int villager, String chore) { this.villager = villager; this.chore = chore; }
  public static void encode(AssignChorePacket msg, FriendlyByteBuf buf) { buf.writeInt(msg.villager); buf.writeUtf(msg.chore, 64); }
  public static AssignChorePacket decode(FriendlyByteBuf buf) { return new AssignChorePacket(buf.readInt(), buf.readUtf(64)); }
  public static void handle(AssignChorePacket msg, Supplier<NetworkEvent.Context> context) {
    context.get().enqueueWork(() -> { ServerPlayer player = context.get().getSender(); Entity entity = player.level().getEntity(msg.villager); if (player.distanceToSqr(entity) > 64) return; entity.getPersistentData().putString("Chore", msg.chore); });
    context.get().setPacketHandled(true);
  }
}
`,
};
const neo = {
  'neoforge/build.gradle': "plugins { id 'net.neoforged.moddev' }\n", 'neoforge/gradle.properties': 'minecraft_version=1.21.1\nneoforge_version=21.1.148\n', 'neoforge/src/main/resources/META-INF/neoforge.mods.toml': modsToml('chores', '1.0.0'),
  // The newer edition keeps its events in Kotlin.
  'neoforge/src/main/kotlin/dev/chores/Events.kt': `package dev.chores
import net.neoforged.bus.api.SubscribeEvent
@EventBusSubscriber(modid = "chores")
object Events {
    @SubscribeEvent
    fun onHurt(event: LivingIncomingDamageEvent) { event.amount = 1f }
    @SubscribeEvent
    fun onTick(event: PlayerTickEvent.Pre) { work(event.entity) }
}
`,
  [`neoforge/${java}/Chores.java`]: `package dev.chores;
@Mod("chores")
public class Chores {
  public static final DeferredRegister.Items ITEMS = DeferredRegister.createItems("chores");
  public static final DeferredItem<Item> BROOM = ITEMS.registerSimpleItem("broom");
  public static final DeferredRegister.DataComponents COMPONENTS = DeferredRegister.createDataComponents(Registries.DATA_COMPONENT_TYPE, "chores");
  public static final Supplier<DataComponentType<Integer>> CHARGE = COMPONENTS.registerComponentType("charge", builder -> builder.networkSynchronized(ByteBufCodecs.VAR_INT));
  public Chores(IEventBus bus, ModContainer container) { ITEMS.register(bus); COMPONENTS.register(bus); bus.addListener(Network::register); }
}
`,
  [`neoforge/${java}/Network.java`]: `package dev.chores;
public class Network {
  public static void register(RegisterPayloadHandlersEvent event) { PayloadRegistrar registrar = event.registrar("1"); registrar.playToServer(AssignChorePayload.TYPE, AssignChorePayload.CODEC, AssignChorePayload::handle); }
}
`,
  [`neoforge/${java}/AssignChorePayload.java`]: `package dev.chores;
public record AssignChorePayload(int villager, String chore) implements CustomPacketPayload {
  public static final Type<AssignChorePayload> TYPE = new Type<>(ResourceLocation.fromNamespaceAndPath("chores", "assign_chore"));
  public static final StreamCodec<FriendlyByteBuf, AssignChorePayload> CODEC = StreamCodec.composite(ByteBufCodecs.INT, AssignChorePayload::villager, ByteBufCodecs.STRING_UTF8, AssignChorePayload::chore, AssignChorePayload::new);
  public Type<AssignChorePayload> type() { return TYPE; }
  public static void handle(AssignChorePayload msg, IPayloadContext context) { Entity entity = context.player().level().getEntity(msg.villager()); entity.getPersistentData().putString("Chore", msg.chore()); }
}
`,
  // A folder name of Minecraft 1.20 is not read by 1.21.
  'neoforge/src/main/resources/data/chores/loot_tables/blocks/bin.json': {}, 'neoforge/src/main/resources/pack.mcmeta': { pack: { pack_format: 15, description: 'x' } },
};
const suite = (root: string) => put(root, { 'settings.gradle': "include 'forge', 'neoforge'\n", 'build.gradle': '', 'gradle.properties': 'mod_id=chores\n', ...forge, ...neo });
const at = (report: AnalysisReport, rule: string) => report.findings.filter(item => item.rule === rule);
const behaviors = (report: AnalysisReport) => new Map(report.tables.find(item => item.id === 'behaviors')!.rows.map(row => [`${row[0]}: ${row[1]}`, row]));

test('MC-02: a port review matches what both editions do and names what only one does', async t => {
  const f = minecraftFixture(t), root = f.at('chores mod'); suite(root); writeFileSync(join(root, 'gradlew'), '#!/bin/sh\ntouch ran\n', { mode: 0o755 });
  const report = await f.core.minecraft.inspect('mc_port_review', { modRoot: root }) as unknown as AnalysisReport, rows = behaviors(report);
  assert.deepEqual((report.data!.editions as any[]).map(side => [side.module, side.loader, side.mcVersion]), [[':forge', 'forge', '1.20.1'], [':neoforge', 'neoforge', '1.21.1']]);
  assert.equal(rows.get('Registry: item:broom')![4], 'same'); assert.match(at(report, 'registry-id-missing')[0].title, /item:old_bucket/);
  // The hurt event was renamed, and it moved to Kotlin; that is the same behavior. The wake-up listener is gone.
  assert.equal(rows.get('Event: LivingHurtEvent → Chores.Events.onHurt')?.[4], 'same', JSON.stringify([...rows.keys()])); assert.match(at(report, 'event-unpaired')[0].title, /PlayerWakeUpEvent/);
  const tick = at(report, 'event-differs'); assert.equal(tick.length, 1); assert.match(tick[0].detail!, /end of the tick and start/);
  assert.deepEqual(tick[0].evidence.map(span => [span.target, span.path.split('/').at(-1)]), [['project', 'Chores.java'], ['project', 'Events.kt']]);
  // One item field became a component without a persistent codec, the other one disappeared.
  assert.match(at(report, 'component-not-saved')[0].title, /charge/i); assert.match(at(report, 'item-migration-missing')[0].title, /Charge/); assert.match(at(report, 'item-field-missing')[0].title, /OwnerName/);
  // The server no longer checks the distance.
  assert.match(at(report, 'handler-check-missing')[0].title, /distance/i); assert.equal(at(report, 'payload-unpaired').length, 0, 'a packet and its payload are one behavior');
  assert.match(at(report, 'resource-path-wrong')[0].title, /loot_table/); assert.equal(at(report, 'pack-format-wrong').length, 1);
  assert.equal(report.findings.some(item => /Chore\b/.test(item.title) && item.rule === 'saved-field-missing'), false, 'entity data that both editions write is not lost');
  assert.equal(existsSync(join(root, 'ran')), false, 'no project code runs'); assert.doesNotMatch(JSON.stringify(report.findings), new RegExp(f.directory));
  await assert.rejects(f.core.minecraft.inspect('mc_port_review', { modRoot: root, map: ['nonsense'] }), /is not a mapping/);
  await assert.rejects(f.core.minecraft.inspect('mc_port_review', { modRoot: root, to: ':fabric' }), /module/);
});

test('MC-02: a mapping pairs renamed behavior, and two separate projects compare like one', async t => {
  const f = minecraftFixture(t), old = f.at('old'), now = f.at('new');
  const plain = (files: Record<string, any>, prefix: string) => Object.fromEntries(Object.entries(files).map(([name, data]) => [name.slice(prefix.length), data]));
  put(old, { 'settings.gradle': '', ...plain(forge, 'forge/') }); put(now, { 'settings.gradle': '', ...plain(neo, 'neoforge/') });
  put(join(now, 'src/main/java/dev/chores'), { 'Pail.java': 'package dev.chores;\nclass Pail { static final DeferredItem<Item> PAIL = Chores.ITEMS.registerSimpleItem("pail"); }\n' });
  const map = ['item:old_bucket=pail'], report = await f.core.minecraft.inspect('mc_port_review', { modRoot: old, otherRoot: now, map }) as unknown as AnalysisReport;
  assert.equal(at(report, 'registry-id-missing').length, 0); assert.deepEqual(behaviors(report).get('Registry: item:old_bucket')!.slice(4), ['mapped', 'your mapping']);
  assert.equal(at(report, 'component-not-saved')[0].evidence[0].target, 'counterpart'); assert.deepEqual(report.targets.map(target => target.role), ['project', 'counterpart']);
});

test('MC-02: a difference marked as intended stays away until its evidence changes', async t => {
  const f = minecraftFixture(t), root = f.at('chores'); suite(root); const run = async () => await f.core.minecraft.inspect('mc_port_review', { modRoot: root }) as unknown as AnalysisReport & { reportId: string };
  const first = await run(), finding = at(first, 'item-field-missing')[0], total = first.findings.length;
  await f.core.rpc('mc.pin', { reportId: first.reportId, fingerprint: finding.fingerprint, pinned: true, cwd: root });
  await assert.rejects(f.core.rpc('mc.pin', { reportId: first.reportId, fingerprint: 'f'.repeat(24), pinned: true, cwd: root }), /not in this report/);
  const second = await run(); assert.equal(at(second, 'item-field-missing').length, 0); assert.deepEqual(second.intended!.map(item => item.fingerprint), [finding.fingerprint]); assert.equal(second.findings.length, total - 1); assert.match(second.summary, /1 of these is marked as intended/);
  // Lines may move; the statement and its evidence stay the same.
  const file = join(root, `forge/${java}/BroomItem.java`), text = readFileSync(file, 'utf8'); writeFileSync(file, text.replace('public class', '// moved\n\npublic class'));
  assert.equal(at(await run(), 'item-field-missing').length, 0);
  writeFileSync(file, text.replace('putString("OwnerName", name)', 'putString("OwnerName", name.trim())')); const changed = await run(); assert.equal(at(changed, 'item-field-missing').length, 1); assert.equal(changed.intended, undefined);
  writeFileSync(file, text); const again = await run(); await f.core.rpc('mc.pin', { reportId: again.reportId, fingerprint: finding.fingerprint, pinned: false, cwd: root }); assert.equal(at(await run(), 'item-field-missing').length, 1);
});
