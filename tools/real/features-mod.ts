/**
 * Generates the "feature test" mod: one jar that exercises the beta's live features in the real
 * game, with hook targets picked from the official 26.2 classes (so it binds whatever the exact
 * bytecode of Minecraft.tick is):
 *
 *   plugin       mixin config plugin: onLoad runs, getMixins adds a mixin, shouldApplyMixin turns one down
 *   field        @Inject at FIELD (a field read in Minecraft.tick)
 *   local        @Inject at INVOKE with MixinExtras @Local (a local of Minecraft.tick)
 *   assign       @Inject at INVOKE_ASSIGN (the call whose result goes into that local)
 *   store        @ModifyVariable at STORE (that local)
 *   new          @Inject at NEW (bound; it runs only if that object is made)
 *   reflection   annotations with defaults, fields, Field.set, Field.toString on the mod's own class
 *   object       a mod object handed to the game's library as plain Object comes back as itself
 *   command      a client command registered through Fabric API (the in-game test runs it)
 *   extendable   a mod class extending a final game class its access widener makes extendable
 *
 * Every check logs "[features] ok <name>"; the mod logs "[features] expect <names>" first.
 *
 *   npx tsx tools/real/features-mod.ts <classes dir (unzipped net/minecraft/**)> <out dir>
 *
 * Writes <out>/src (mod sources + resources) and <out>/widened (a final game class with `final`
 * cleared, for javac only: Fabric's Loom does the same at compile time). Nothing from Minecraft goes
 * into the jar: the mod only names game members, as any mod does.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { RawClass } from "../../src/hookgen/rawclass.ts";
import { instructions, insnLength, localAccess, localVariables, readCode } from "../../src/hookgen/code.ts";
import { parseMethodDesc } from "../../src/runtime/values.ts";

const [classesDir, outDir] = process.argv.slice(2);
if (!classesDir || !outDir) {
  console.error("usage: features-mod.ts <classes dir> <out dir>");
  process.exit(2);
}
const MC = "net/minecraft/client/Minecraft";
const classFile = (n: string) => join(classesDir, `${n}.class`);
const raw = (n: string): RawClass | null => (existsSync(classFile(n)) ? RawClass.read(new Uint8Array(readFileSync(classFile(n)))) : null);
const put = (p: string, text: string | Uint8Array) => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
};

/** A type the mod's Java source can name: primitives, java.*, or a public top-level game class. */
function javaType(desc: string): string | null {
  const prims: Record<string, string> = { I: "int", J: "long", F: "float", D: "double", Z: "boolean", S: "short", B: "byte", C: "char" };
  if (Object.hasOwn(prims, desc)) return prims[desc];
  if (!desc.startsWith("L")) return null;
  const n = desc.slice(1, -1);
  if (n.includes("$")) return null;
  if (n.startsWith("java/")) return n.replace(/\//g, ".");
  const c = raw(n);
  if (!c || !(c.access & 0x0001)) return null;
  return n.replace(/\//g, ".");
}

const mc = raw(MC);
if (!mc) throw new Error(`${MC} not found under ${classesDir}`);
const tick = mc.methods.find((m) => mc.memberName(m) === "tick" && mc.memberDesc(m) === "()V");
if (!tick) throw new Error("Minecraft.tick()V not found");
const code = readCode(tick.attrs.find((a) => a.name === "Code")!.data, (r) => mc.readAttrs(r));
const bytes = code.code;
const pcs = instructions(bytes);
const lvt = localVariables(code, (i) => mc.cp.utf8(i));
const u2 = (pc: number) => (bytes[pc] << 8) | bytes[pc + 1];
const isInvoke = (op: number) => op === 0xb6 || op === 0xb7 || op === 0xb8 || op === 0xb9;
const isBranch = (op: number) => (op >= 0x99 && op <= 0xa8) || op === 0xc6 || op === 0xc7 || op === 0xc8 || op === 0xc9 || op === 0xaa || op === 0xab || (op >= 0xac && op <= 0xb1) || op === 0xbf;
const memberAt = (pc: number) => mc.cp.memberRef(u2(pc + 1));
/** Calls the build can hook: game (client side), its libraries' calls stay out; Java calls are fine. */
const hookableOwner = (o: string) => (o.startsWith("net/minecraft/") && !o.startsWith("net/minecraft/server/")) || o.startsWith("com/mojang/") || o.startsWith("java/");
const invokeTarget = (pc: number) => {
  const r = memberAt(pc);
  return `L${r.owner};${r.name}${r.desc}`;
};
/** Mixin's ordinal for a call/field site: earlier instructions with the same opcode family and target. */
const ordinalOf = (pc: number, same: (p: number) => boolean) => pcs.filter((p) => p < pc && same(p)).length;
const firstBranch = pcs.find((p) => isBranch(bytes[p])) ?? Infinity;

const features: string[] = ["plugin", "plugin-extra", "reflection", "object", "command"];
const bonus: string[] = [];
const mixins: Record<string, string> = {};
const imports = `import net.minecraft.client.Minecraft;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.*;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;
import com.llamalad7.mixinextras.sugar.Local;
import livemods.features.FeaturesMod;`;
const report: string[] = [];

// FIELD: a read of one of Minecraft's own fields, before the first branch if there is one (it runs every tick).
{
  const reads = pcs.filter((p) => bytes[p] === 0xb4 && memberAt(p).owner === MC);
  const pc = reads.find((p) => p < firstBranch) ?? reads[0];
  if (pc !== undefined) {
    const f = memberAt(pc);
    const target = `L${f.owner};${f.name}:${f.desc}`;
    const ord = ordinalOf(pc, (p) => bytes[p] === 0xb4 && invokeKey(p) === invokeKey(pc));
    mixins.FieldMixin = `package livemods.features.mixin;
${imports}
@Mixin(Minecraft.class)
public class FieldMixin {
  @Inject(method = "tick", at = @At(value = "FIELD", target = "${target}", opcode = 180, ordinal = ${ord}))
  private void livemods$field(CallbackInfo ci) { FeaturesMod.ok("field"); }
}`;
    features.push("field");
    report.push(`field: ${target} #${ord}${pc < firstBranch ? " (before the first branch)" : ""}`);
  } else report.push("field: no field read in Minecraft.tick");
}
function invokeKey(p: number): string {
  const r = memberAt(p);
  return `${r.owner}.${r.name}${r.desc}`;
}

// A local: stored right after a call returning its type, named in the LVT from the next instruction,
// with a call inside its scope where it can be captured.
{
  let done = false;
  for (let i = 1; i < pcs.length && !done; i++) {
    const pc = pcs[i];
    const acc = localAccess(bytes, pc);
    if (!acc?.store) continue;
    const next = pc + insnLength(bytes, pc);
    const v = lvt.find((x) => x.slot === acc.slot && x.start === next);
    if (!v) continue;
    const prev = pcs[i - 1];
    if (!isInvoke(bytes[prev]) || bytes[prev] === 0xb7) continue;
    const call = memberAt(prev);
    if (parseMethodDesc(call.desc).ret !== v.desc || !hookableOwner(call.owner)) continue;
    const type = javaType(v.desc);
    if (!type) continue;
    const use = pcs.find((p) => p >= v.start && p < v.start + v.length && isInvoke(bytes[p]) && bytes[p] !== 0xb7 && hookableOwner(memberAt(p).owner));
    if (use === undefined) continue;
    const useOrd = ordinalOf(use, (p) => isInvoke(bytes[p]) && invokeKey(p) === invokeKey(use));
    const assignOrd = ordinalOf(prev, (p) => isInvoke(bytes[p]) && invokeKey(p) === invokeKey(prev));
    const storeOrd = pcs.filter((p) => p < pc && localAccess(bytes, p)?.store && localAccess(bytes, p)!.slot === acc.slot).length;
    const isRef = v.desc.startsWith("L");
    mixins.LocalMixin = `package livemods.features.mixin;
${imports}
@Mixin(Minecraft.class)
public class LocalMixin {
  @Inject(method = "tick", at = @At(value = "INVOKE", target = "${invokeTarget(use)}", ordinal = ${useOrd}))
  private void livemods$local(CallbackInfo ci, @Local(index = ${v.slot}) ${type} value) { ${isRef ? "if (value != null) " : ""}FeaturesMod.ok("local"); }

  @Inject(method = "tick", at = @At(value = "INVOKE_ASSIGN", target = "${invokeTarget(prev)}", ordinal = ${assignOrd}))
  private void livemods$assign(CallbackInfo ci) { FeaturesMod.ok("assign"); }

  @ModifyVariable(method = "tick", at = @At(value = "STORE", ordinal = ${storeOrd}), index = ${v.slot})
  private ${type} livemods$store(${type} value) { FeaturesMod.ok("store"); return value; }
}`;
    features.push("local", "assign", "store");
    report.push(`local: ${v.name} (slot ${v.slot}, ${v.desc}) from ${invokeTarget(prev)} #${assignOrd}, captured at ${invokeTarget(use)} #${useOrd}, store #${storeOrd}`);
    done = true;
  }
  if (!done) report.push("local: no suitable local in Minecraft.tick");
}

// NEW: an object Minecraft.tick makes (bound; whether it runs depends on the game state).
{
  const news = pcs.filter((p) => bytes[p] === 0xbb && javaType(`L${mc.cp.className(u2(p + 1))};`) && hookableOwner(mc.cp.className(u2(p + 1))));
  const pc = news.find((p) => mc.cp.className(u2(p + 1)).startsWith("net/minecraft/") && !/(Exception|Error)$/.test(mc.cp.className(u2(p + 1)))) ?? news.find((p) => !/(Exception|Error)$/.test(mc.cp.className(u2(p + 1)))) ?? news[0];
  if (pc !== undefined) {
    const cls = mc.cp.className(u2(pc + 1));
    mixins.NewMixin = `package livemods.features.mixin;
${imports}
@Mixin(Minecraft.class)
public class NewMixin {
  @Inject(method = "tick", at = @At(value = "NEW", target = "${cls}", ordinal = 0))
  private void livemods$new(CallbackInfo ci) { FeaturesMod.ok("new"); }
}`;
    bonus.push("new");
    report.push(`new: ${cls}`);
  } else report.push("new: no object made in Minecraft.tick");
}

// In a world: the HUD asks for a diamond sword's tooltip (setTooltipForNextFrame with an ItemStack),
// so tooltip mods' hooks run in the world (Iceberg, AppleSkin's and Durability Tooltip's lines). The
// in-game test checks this after it enters a world ("[features] world ...").
const world: string[] = [];
{
  const HUD = "net/minecraft/client/gui/Hud";
  const GG = "net/minecraft/client/gui/GuiGraphicsExtractor";
  const hud = raw(HUD);
  const gg = raw(GG);
  const items = raw("net/minecraft/world/item/Items");
  const hudM = hud?.methods.find((m) => hud.memberName(m) === "extractRenderState" && hud.memberDesc(m) === `(L${GG};Lnet/minecraft/client/DeltaTracker;)V`);
  const tipM = gg?.methods.find((m) => gg.memberName(m) === "setTooltipForNextFrame" && gg.memberDesc(m) === "(Lnet/minecraft/client/gui/Font;Lnet/minecraft/world/item/ItemStack;II)V");
  const sword = items?.fields.find((f) => items.memberName(f) === "DIAMOND_SWORD" && items.memberDesc(f) === "Lnet/minecraft/world/item/Item;");
  const stack = raw("net/minecraft/world/item/ItemStack");
  const stackCtor = stack?.methods.some((m) => stack.memberName(m) === "<init>" && stack.memberDesc(m) === "(Lnet/minecraft/world/level/ItemLike;)V" && m.access & 0x0001);
  const mcField = (n: string, d: string) => mc.fields.some((f) => mc.memberName(f) === n && mc.memberDesc(f) === d && f.access & 0x0001);
  const fields = mcField("player", "Lnet/minecraft/client/player/LocalPlayer;") && mcField("font", "Lnet/minecraft/client/gui/Font;");
  if (hud && hudM && tipM && sword && stackCtor && fields && hud.access & 0x0001 && tipM.access & 0x0001) {
    mixins.WorldMixin = `package livemods.features.mixin;
${imports}
@Mixin(net.minecraft.client.gui.Hud.class)
public class WorldMixin {
  private static int frames;
  @Inject(method = "extractRenderState", at = @At("HEAD"))
  private void livemods$tooltip(net.minecraft.client.gui.GuiGraphicsExtractor g, net.minecraft.client.DeltaTracker d, CallbackInfo ci) {
    Minecraft mc = Minecraft.getInstance();
    if (mc.player == null || frames >= 600) return;
    frames++;
    g.setTooltipForNextFrame(mc.font, new net.minecraft.world.item.ItemStack(net.minecraft.world.item.Items.DIAMOND_SWORD), 8, 60);
    FeaturesMod.ok("world-tooltip");
  }
}`;
    world.push("world-tooltip");
    report.push("world-tooltip: Hud.extractRenderState HEAD -> GuiGraphicsExtractor.setTooltipForNextFrame(Font, ItemStack, int, int)");
  } else report.push(`world-tooltip: not generated (Hud.extractRenderState ${!!hudM}, setTooltipForNextFrame(ItemStack) ${!!tipM}, Items.DIAMOND_SWORD ${!!sword}, new ItemStack(ItemLike) ${!!stackCtor}, Minecraft.player/font ${fields})`);
}

// Plugin: BrokenMixin must never apply (it would throw); ExtraMixin comes from getMixins().
mixins.BrokenMixin = `package livemods.features.mixin;
${imports}
@Mixin(Minecraft.class)
public class BrokenMixin {
  @Inject(method = "tick", at = @At("HEAD"))
  private void livemods$broken(CallbackInfo ci) { throw new IllegalStateException("the mixin plugin should have turned this mixin down"); }
}`;
mixins.ExtraMixin = `package livemods.features.mixin;
${imports}
@Mixin(Minecraft.class)
public class ExtraMixin {
  @Inject(method = "tick", at = @At("HEAD"))
  private void livemods$extra(CallbackInfo ci) { FeaturesMod.ok("plugin-extra"); }
}`;

// Extendable: a final, public client class with a public constructor the mod can call with simple
// values (ints, floats, booleans, a text component, the game's font). Fewest parameters first.
let ext: { cls: string; args: string } | null = null;
{
  const ARG: Record<string, string> = { I: "1", F: "1.0f", Z: "false", "Lnet/minecraft/network/chat/Component;": `net.minecraft.network.chat.Component.literal("Live Mods")`, "Lnet/minecraft/client/gui/Font;": "net.minecraft.client.Minecraft.getInstance().font" };
  const dir = join(classesDir, "net/minecraft/client");
  const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : n.endsWith(".class") ? [join(d, n)] : []));
  const found: { file: string; cls: string; desc: string; n: number }[] = [];
  for (const f of existsSync(dir) ? walk(dir).sort() : []) {
    const c = RawClass.read(new Uint8Array(readFileSync(f)));
    const name = c.cp.className(c.thisClass);
    const sup = c.superName();
    if (name.includes("$") || !(c.access & 0x0001) || !(c.access & 0x0010) || c.access & (0x0200 | 0x0400 | 0x4000 | 0x2000) || sup === "java/lang/Record" || sup === "java/lang/Enum") continue;
    for (const m of c.methods) {
      if (c.memberName(m) !== "<init>" || !(m.access & 0x0001)) continue;
      const params = parseMethodDesc(c.memberDesc(m)).params;
      if (params.every((d) => Object.hasOwn(ARG, d))) found.push({ file: f, cls: name, desc: c.memberDesc(m), n: params.length });
    }
  }
  // Prefer GUI classes (their peers are what mods extend), then the fewest parameters.
  found.sort((x, y) => Number(!x.cls.includes("/gui/")) - Number(!y.cls.includes("/gui/")) || x.n - y.n || x.cls.localeCompare(y.cls));
  report.push(`extendable candidates: ${found.slice(0, 8).map((f) => `${f.cls}${f.desc}`).join(" ") || "none"}`);
  const pick = found[0];
  if (pick) {
    const c = RawClass.read(new Uint8Array(readFileSync(pick.file)));
    ext = { cls: pick.cls, args: parseMethodDesc(pick.desc).params.map((d) => ARG[d]).join(", ") };
    c.access &= ~0x0010;
    put(join(outDir, "widened", `${pick.cls}.class`), c.write());
  }
  report.push(ext ? `extendable: ${ext.cls}(${ext.args})` : "extendable: no final client class with a simple public constructor");
  if (ext) features.push("extendable");
}

const src = join(outDir, "src");
const javaName = (n: string) => n.replace(/\//g, ".");
put(
  join(src, "fabric.mod.json"),
  JSON.stringify(
    {
      schemaVersion: 1,
      id: "livemods_features",
      version: "1.0.0",
      name: "Live Mods feature test",
      description: "Exercises the live engine's features in the real game (generated by tools/real/features-mod.ts).",
      environment: "client",
      entrypoints: { client: ["livemods.features.FeaturesMod"] },
      mixins: ["livemods_features.mixins.json"],
      ...(ext ? { accessWidener: "livemods_features.accesswidener" } : {}),
      depends: { fabricloader: ">=0.19.0" },
    },
    null,
    2,
  ),
);
put(join(src, "livemods_features.mixins.json"), JSON.stringify({ required: true, package: "livemods.features.mixin", plugin: "livemods.features.FeaturesPlugin", client: Object.keys(mixins).filter((m) => m !== "ExtraMixin").sort() }, null, 2));
if (ext) put(join(src, "livemods_features.accesswidener"), `accessWidener v2 named\nextendable class ${ext.cls}\n`);
for (const [n, text] of Object.entries(mixins)) put(join(src, `livemods/features/mixin/${n}.java`), text);

put(
  join(src, "livemods/features/FeaturesPlugin.java"),
  `package livemods.features;
import java.util.List;
import java.util.Set;
import org.objectweb.asm.tree.ClassNode;
import org.spongepowered.asm.mixin.extensibility.IMixinConfigPlugin;
import org.spongepowered.asm.mixin.extensibility.IMixinInfo;
public class FeaturesPlugin implements IMixinConfigPlugin {
  private boolean targetsSeen;
  @Override public void onLoad(String mixinPackage) { if ("livemods.features.mixin".equals(mixinPackage)) FeaturesMod.ok("plugin"); }
  @Override public String getRefMapperConfig() { return null; }
  @Override public boolean shouldApplyMixin(String targetClassName, String mixinClassName) { return !mixinClassName.endsWith(".BrokenMixin"); }
  @Override public void acceptTargets(Set<String> myTargets, Set<String> otherTargets) { targetsSeen = myTargets.contains("net.minecraft.client.Minecraft"); if (!targetsSeen) System.out.println("[features] plugin targets: " + myTargets); }
  @Override public List<String> getMixins() { return List.of("ExtraMixin"); }
  @Override public void preApply(String targetClassName, ClassNode targetClass, String mixinClassName, IMixinInfo mixinInfo) {}
  @Override public void postApply(String targetClassName, ClassNode targetClass, String mixinClassName, IMixinInfo mixinInfo) {}
}`,
);
put(
  join(src, "livemods/features/Opt.java"),
  `package livemods.features;
import java.lang.annotation.*;
@Retention(RetentionPolicy.RUNTIME) @Target(ElementType.FIELD)
public @interface Opt { String label() default "?"; int max() default 10; }`,
);
put(
  join(src, "livemods/features/Settings.java"),
  `package livemods.features;
public class Settings {
  @Opt(label = "speed", max = 5) public int speed = 3;
  @Opt public boolean on = true;
  public String plain = "x";
}`,
);
put(
  join(src, "livemods/features/Token.java"),
  `package livemods.features;
/** A plain mod object (no game supertype): the game only ever sees it as Object. */
public class Token { final String name; Token(String name) { this.name = name; } @Override public String toString() { return "Token(" + name + ")"; } }`,
);
if (ext)
  put(
    join(src, "livemods/features/Ext.java"),
    `package livemods.features;
/** Extends a final game class (made extendable by this mod's access widener). */
public class Ext extends ${javaName(ext.cls)} {
  public Ext() { super(${ext.args}); }
}`,
  );
put(
  join(src, "livemods/features/FeaturesMod.java"),
  `package livemods.features;
import com.google.common.base.MoreObjects;
import java.lang.reflect.Field;
import java.util.HashSet;
import java.util.Set;
import net.fabricmc.api.ClientModInitializer;
import net.fabricmc.fabric.api.client.command.v2.ClientCommandRegistrationCallback;
import net.fabricmc.fabric.api.client.command.v2.ClientCommands;
import net.minecraft.network.chat.Component;

public class FeaturesMod implements ClientModInitializer {
  private static final Set<String> DONE = new HashSet<>();
  public static void ok(String what) { if (DONE.add(what)) System.out.println("[features] ok " + what); }

  @Override
  public void onInitializeClient() {
    System.out.println("[features] expect ${features.join(",")}");
    System.out.println("[features] bonus ${bonus.join(",")}");
    System.out.println("[features] world ${world.join(",")}");
    // Reflection on the mod's own classes (what config libraries do).
    try {
      Settings s = Settings.class.getDeclaredConstructor().newInstance();
      StringBuilder sb = new StringBuilder();
      for (Field f : Settings.class.getDeclaredFields()) {
        Opt o = f.getAnnotation(Opt.class);
        if (o != null) sb.append(o.label()).append(o.max()).append(',');
      }
      Field speed = Settings.class.getField("speed");
      speed.set(s, 4);
      String text = String.valueOf(speed);
      if (sb.toString().equals("speed5,?10,") && s.speed == 4 && text.equals("public int livemods.features.Settings.speed")) ok("reflection");
      else System.out.println("[features] reflection mismatch: " + sb + " " + s.speed + " " + text);
    } catch (ReflectiveOperationException e) {
      System.out.println("[features] reflection failed: " + e);
    }
    // A mod object through the game's library as plain Object, and back.
    Token mine = new Token("t");
    Object back = MoreObjects.firstNonNull(mine, "other");
    if (back == mine) ok("object");
    else System.out.println("[features] object came back as " + back);
    // A client command (run by the in-game test through the chat path).
    ClientCommandRegistrationCallback.EVENT.register((dispatcher, context) -> {
      dispatcher.register(ClientCommands.literal("livemods").executes(c -> {
        c.getSource().sendFeedback(Component.literal("Live Mods: the client command ran"));
        ok("command-ran");
        return 1;
      }));
      ok("command");
    });
${ext ? `    // A subclass of a final game class (access widener: extendable).
    Object e = new Ext();
    if (e instanceof ${javaName(ext.cls)}) ok("extendable");` : ""}
  }
}`,
);
put(join(outDir, "features.txt"), [`expect: ${features.join(",")}`, `bonus: ${bonus.join(",")}`, `world: ${world.join(",")}`, ...report].join("\n") + "\n");
console.log(readFileSync(join(outDir, "features.txt"), "utf8"));
