package com.example.addon.mixin;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.Redirect;
@Mixin(targets = "town.stead.entity.Worker")
public abstract class WorkerMixin {
  @Shadow private int energy;
  @Shadow private int wages;
  @Inject(method = "work", at = @At(value = "INVOKE", target = "Ltown/stead/entity/Worker;rest()V", ordinal = 1)) private void good() {}
  @Inject(method = "work", at = @At(value = "INVOKE", target = "Ltown/stead/entity/Worker;rest()V", ordinal = 2)) private void late() {}
  @Inject(method = "tick", at = @At("HEAD")) private void overloaded() {}
  @Inject(method = "tick(I)V", at = @At("HEAD")) private void exact() {}
  @Inject(method = "sleep", at = @At("HEAD"), require = 1) private void gone() {}
  @Redirect(method = "work", at = @At(value = "INVOKE", target = "Ltown/stead/entity/Worker;rest()V", ordinal = 0)) private void swap() {}
}
