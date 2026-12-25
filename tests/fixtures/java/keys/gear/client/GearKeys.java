package gear.client;

import com.mojang.blaze3d.platform.InputConstants;
import net.minecraft.client.KeyMapping;
import net.minecraftforge.client.settings.KeyConflictContext;
import net.minecraftforge.client.settings.KeyModifier;

public class GearKeys {
    public static final KeyMapping ABILITY = new KeyMapping("key.gear.ability", KeyConflictContext.IN_GAME, InputConstants.Type.KEYSYM, 82, "key.categories.gear");
    public static final KeyMapping SORT = new KeyMapping("key.gear.sort", KeyConflictContext.GUI, InputConstants.Type.KEYSYM, 90, "key.categories.gear");
    public static final KeyMapping MAP = new KeyMapping("key.gear.map", KeyConflictContext.IN_GAME, KeyModifier.CONTROL, InputConstants.Type.KEYSYM, 77, "key.categories.gear");
}
