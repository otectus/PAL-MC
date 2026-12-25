package com.example.sides;

import com.example.sides.client.Screens;
import net.neoforged.api.distmarker.Dist;
import net.neoforged.fml.ModList;
import net.neoforged.fml.common.Mod;
import net.neoforged.fml.loading.FMLEnvironment;
import net.neoforged.neoforge.network.registration.PayloadRegistrar;

/** Every way a mod keeps to one side, or outlives a missing mod, that must not be reported, and two that must. */
@Mod("sides")
public class SidesMod {
  static final boolean CHORES = ModList.get().isLoaded("townstead");

  public SidesMod(PayloadRegistrar registrar) {
    if (FMLEnvironment.dist == Dist.CLIENT) Screens.checked();
    early();
    registrar.playToClient("open", () -> Screens.received()).playToServer("ask", () -> Wrong.onServer());
    try { Caught.use(); } catch (LinkageError missing) { System.out.println("no chores"); }
    if (TownsteadCompat.isAvailable()) Asked.use();
    if (ModList.get().isLoaded("townstead") || ModList.get().isLoaded("other")) Either.use();
    if (!ModList.get().isLoaded("townstead")) Backwards.use();
    combine(3);
  }
  private static void early() { if (FMLEnvironment.dist != Dist.CLIENT) return; Screens.checked(); }
  /** Many checks on many paths: the walk must stay small. */
  private static void combine(int depth) {
    if (ModList.get().isLoaded("a")) next(depth); if (ModList.get().isLoaded("b")) next(depth); if (ModList.get().isLoaded("c")) next(depth); if (ModList.get().isLoaded("d")) next(depth);
    if (ModList.get().isLoaded("e")) next(depth); if (ModList.get().isLoaded("f")) next(depth); if (ModList.get().isLoaded("g")) next(depth); if (ModList.get().isLoaded("h")) next(depth);
  }
  private static void next(int depth) { if (depth > 0) combine(depth - 1); }
}
class TownsteadCompat { static boolean isAvailable() { return SidesMod.CHORES; } }
class Wrong { static void onServer() { com.example.sides.client.ServerScreen.open(); } }
class Caught { static void use() { town.stead.api.Chores.assign("a", "b"); } }
class Asked { static void use() { town.stead.api.Chores.assign("a", "b"); } }
class Either { static void use() { town.stead.api.Chores.assign("a", "b"); } }
class Backwards { static void use() { town.stead.api.Chores.assign("a", "b"); } }
