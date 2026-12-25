package com.example.addon;
import net.neoforged.bus.api.IEventBus;
import net.neoforged.fml.ModList;
import net.neoforged.fml.common.Mod;
@Mod("addon")
public class AddonMod {
  public AddonMod(IEventBus bus) {
    Registration.init();
    if (ModList.get().isLoaded("townstead")) com.example.addon.compat.ChoreCompat.init();
    if (Compat.present()) com.example.addon.compat.HomeCompat.open();
  }
}
