package com.example.addon.compat;
import town.stead.api.HomeAction;
public class HomeCompat extends HomeAction { public void changeHome(String villager) {} public static void open() { new HomeCompat().changeHome("ada"); } }
