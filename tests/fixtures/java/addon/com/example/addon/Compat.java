package com.example.addon;
import net.neoforged.fml.ModList;
public class Compat { public static boolean present() { return ModList.get().isLoaded("townstead"); } }
