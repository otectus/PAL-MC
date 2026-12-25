package com.example.addon;
import net.minecraft.client.gui.screens.Screen;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.fml.common.EventBusSubscriber;
import net.neoforged.neoforge.event.tick.PlayerTickEvent;
@EventBusSubscriber
public class CommonEvents { @SubscribeEvent public static void tick(PlayerTickEvent event) {} static void refresh(Screen screen) {} }
