/**
 * The toy game's contract, plus a pure-JS implementation used by unit tests.
 * The TeaVM build (java/) implements the same contract in Java -> Wasm-GC, with the same handles:
 * 1 = Gui, 2 = GuiGraphics, 3 = Minecraft. Hook ids match hooktable.json.
 *
 * This is NOT Minecraft code. The class and method names mirror Minecraft's so that real mixin
 * targets in test mods bind to it.
 */
import type { BridgeSpec, HookGlue, Originals } from "../../src/runtime/handles.ts";

export interface GameApi {
  readonly name: string;
  readonly bridgeSpec: BridgeSpec;
  /** The real call / method body behind INVOKE and METHOD hooks (4, 6, 8). */
  readonly originals: Originals;
  /** Gui.renderTitle(GuiGraphics, int x): hook sites ARG 7, INVOKE 6 (getLaunchedVersion), CONSTANT 5, INVOKE 4 (drawString). */
  title(x: number): void;
  /** Minecraft.getLaunchedVersion(): METHOD hook 8. */
  version(): string;
  attach(glue: HookGlue): void;
  setHook(id: number, on: boolean): void;
  /** Renders one frame (Gui.render with hook sites). Returns how many frames actually rendered so far. */
  frame(partialTick: number): number;
  getFps(): number;
  ticks(): number;
  /** Draw calls since the last drain, formatted "text@x,y#rrggbb". */
  drainDraws(): string[];
  /** Hook-cost micro benchmark: runs `n` tick() calls inside the game. mode 0 = no hook site, 1 = hook site. */
  bench?(mode: number, n: number): number;
}

export const GUI = 1;
export const GFX = 2;
export const MC = 3;

const hex = (c: number) => (c >>> 0).toString(16).padStart(6, "0");

export class JsToyGame implements GameApi {
  readonly name = "js-toy";
  private readonly on = new Set<number>();
  private glue: HookGlue | null = null;
  private rendered = 0;
  private fps = 1234;
  private tickCount = 0;
  private draws: string[] = [];

  readonly bridgeSpec: BridgeSpec = {
    methods: {
      "net/minecraft/client/gui/GuiGraphics.drawString(Ljava/lang/String;III)V": (_self, [s, x, y, c]) => this.drawString(s as string, x as number, y as number, c as number),
      "net/minecraft/client/Minecraft.getInstance()Lnet/minecraft/client/Minecraft;": () => MC,
      "net/minecraft/client/Minecraft.getFps()I": () => this.getFps(),
      "net/minecraft/client/Minecraft.tick()V": () => this.tick(),
      "net/minecraft/client/gui/Gui.render(Lnet/minecraft/client/gui/GuiGraphics;F)V": (_self, [, pt]) => void this.frame(pt as number),
      "net/minecraft/client/Minecraft.getLaunchedVersion()Ljava/lang/String;": () => this.version(),
      "net/minecraft/client/gui/Gui.renderTitle(Lnet/minecraft/client/gui/GuiGraphics;I)V": (_self, [, x]) => this.title(x as number),
    },
    fields: {
      "net/minecraft/client/Minecraft.fps:I": { get: () => this.fps, set: (_s, v) => void (this.fps = v as number) },
    },
  };

  readonly originals: Originals = {
    4: (_recv, [s, x, y, c]) => this.drawString(s as string, x as number, y as number, c as number),
    6: () => this.version(),
    8: () => this.versionBody(),
  };

  title(x0: number): void {
    const g = this.glue!;
    let x = x0;
    if (this.on.has(7)) x = g.fireArg(7, GUI, x, [GFX, x]) as number;
    let v: string;
    if (this.on.has(6)) {
      v = g.fireCall(6, GUI, MC, [], [GFX, x]) as string;
      if (g.takeCancel()) return;
    } else v = this.version();
    let color = 0xaaaaaa;
    if (this.on.has(5)) color = g.fireConst(5, GUI, color, [GFX, x]) as number;
    const text = "Minecraft " + v;
    if (this.on.has(4)) {
      g.fireCall(4, GUI, GFX, [text, x, 2, color], [GFX, x]);
      if (g.takeCancel()) return;
    } else this.drawString(text, x, 2, color);
  }

  version(): string {
    if (this.on.has(8)) return this.glue!.fireMethod(8, MC, []) as string;
    return this.versionBody();
  }

  private versionBody(): string {
    return "26.2";
  }

  attach(glue: HookGlue): void {
    this.glue = glue;
  }
  setHook(id: number, on: boolean): void {
    if (on) this.on.add(id);
    else this.on.delete(id);
  }

  private drawString(s: string, x: number, y: number, c: number): void {
    this.draws.push(`${s}@${x},${y}#${hex(c)}`);
  }

  frame(pt: number): number {
    // Gui.render(GuiGraphics, float) with hook sites at HEAD (0, cancellable) and TAIL (1)
    if (this.on.has(0) && this.glue!.fireVoid(0, GUI, GFX, pt) !== 0) return this.rendered;
    this.rendered++;
    this.drawString("hud", 0, 0, 0xffffff);
    if (this.on.has(1)) this.glue!.fireVoid(1, GUI, GFX, pt);
    return this.rendered;
  }

  getFps(): number {
    let v = this.fps;
    if (this.on.has(2)) v = this.glue!.fireValue(2, MC, v) as number;
    return v;
  }

  private tick(): void {
    if (this.on.has(3) && this.glue!.fireVoid(3, MC) !== 0) return;
    this.tickCount++;
  }

  ticks(): number {
    return this.tickCount;
  }

  drainDraws(): string[] {
    const d = this.draws;
    this.draws = [];
    return d;
  }

  bench(mode: number, n: number): number {
    let s = 0;
    for (let i = 0; i < n; i++) {
      if (mode === 1 && this.on.has(3) && this.glue!.fireVoid(3, MC) !== 0) continue;
      s = (s + i) | 0;
    }
    return s;
  }
}
