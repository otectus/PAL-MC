package net.neoforged.bus.api;
public interface IEventBus { void register(Object target); <T> void addListener(java.util.function.Consumer<T> listener); }
