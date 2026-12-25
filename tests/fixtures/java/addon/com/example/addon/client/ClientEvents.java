package com.example.addon.client;
import net.minecraft.client.gui.screens.Screen;
import net.neoforged.api.distmarker.Dist;
import net.neoforged.bus.api.SubscribeEvent;
import net.neoforged.fml.common.EventBusSubscriber;
import net.neoforged.neoforge.event.tick.PlayerTickEvent;
@EventBusSubscriber(Dist.CLIENT)
public class ClientEvents { @SubscribeEvent public static void tick(PlayerTickEvent event) { open(new Screen()); } static void open(Screen screen) { screen.init(); } }
