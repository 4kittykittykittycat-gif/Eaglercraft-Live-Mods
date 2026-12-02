package net.fabricmc.fabric.api.event;

/** Test stand-in with Fabric API's public signature (Apache-2.0 API surface). */
public abstract class Event<T> {
  protected volatile T invoker;
  public final T invoker() { return invoker; }
  public abstract void register(T listener);
}
