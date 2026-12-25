package net.minecraft.client;

import com.mojang.blaze3d.platform.InputConstants;
import net.minecraftforge.client.settings.KeyConflictContext;
import net.minecraftforge.client.settings.KeyModifier;

public class KeyMapping {
    public KeyMapping(String name, int key, String category) {}
    public KeyMapping(String name, KeyConflictContext context, InputConstants.Type type, int key, String category) {}
    public KeyMapping(String name, KeyConflictContext context, KeyModifier modifier, InputConstants.Type type, int key, String category) {}
}
