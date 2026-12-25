package org.spongepowered.asm.mixin.injection;
import java.lang.annotation.*;
@Retention(RetentionPolicy.RUNTIME) public @interface Inject { String[] method(); At[] at(); int require() default -1; }
