package org.spongepowered.asm.mixin;
import java.lang.annotation.*;
@Retention(RetentionPolicy.CLASS) public @interface Shadow { String prefix() default "shadow$"; }
