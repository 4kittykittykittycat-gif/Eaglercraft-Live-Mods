/**
 * Mod code's own errors never reach the page: whatever slips past every guard (a mod's code run from the
 * page's clock, an event) is logged and stopped here, before the game's error handler sees it and stops
 * the game. Run 49134420851: an instruction-budget error from Euphoria Patcher's timer stopped the game,
 * shard 8 never reached a world and 13 mods went unmeasured. The game's own errors (Wasm traps) go on.
 *
 * Capture listeners on the window run before its other listeners and its onerror handler.
 */
import { HostError, JavaThrow } from "../runtime/values.ts";

export function shieldModErrors(target: EventTarget, warn: (msg: string) => void): void {
  const ours = (e: unknown) => e instanceof HostError || e instanceof JavaThrow;
  const stop = (ev: Event, err: unknown) => {
    if (!ours(err)) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    warn(`[livemods] a mod's error reached the page and was stopped there: ${String((err as Error).message).slice(0, 300)}`);
  };
  target.addEventListener("error", (ev) => stop(ev, (ev as ErrorEvent).error), true);
  target.addEventListener("unhandledrejection", (ev) => stop(ev, (ev as PromiseRejectionEvent).reason), true);
}
