package town.stead.entity;
public class Worker {
  private int energy;
  public void rest() { energy++; }
  public void work() { rest(); if (energy > 2) rest(); }
  public void tick() { work(); }
  public void tick(int times) { for (int i = 0; i < times; i++) work(); }
}
