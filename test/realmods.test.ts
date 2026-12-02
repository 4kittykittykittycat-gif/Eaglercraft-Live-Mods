/**
 * The real-game test mods (mods/), compiled against stand-ins with the real 26.2 names, loaded
 * through the page runtime with a fake client. Same hook table shape as tools/real/hooks.decl.json.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { installModlab } from "../src/web/page.ts";
import type { HookTable } from "../src/runtime/hooktable.ts";
import { javaAvailable } from "./helpers.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const java = javaAvailable();
const files = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? files(join(d, n)) : n.endsWith(".java") ? [join(d, n)] : []));

const MC = "net/minecraft/client/Minecraft", GG = "net/minecraft/client/gui/GuiGraphicsExtractor", TS = "net/minecraft/client/gui/screens/TitleScreen", FONT = "Lnet/minecraft/client/gui/Font;";
const table: HookTable = {
  schema: 1,
  kind: "hooktable",
  baseBuildId: "test-real-names",
  minecraftVersion: "26.2",
  hooks: [
    { id: 0, owner: MC, method: "tick()V", at: "HEAD", cancellable: true },
    { id: 1, owner: TS, method: `extractRenderState(L${GG};IIF)V`, at: "TAIL" },
  ],
  classes: { [MC]: ["getInstance()Lnet/minecraft/client/Minecraft;", `font:${FONT}`], [GG]: [`text(${FONT}Ljava/lang/String;III)V`], [TS]: [] },
} as HookTable;

test("real-game test mods: tick counter and title text run through the page runtime", { skip: !java && "no java on PATH" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "realmods-"));
  execFileSync("javac", ["-nowarn", "-d", join(dir, "stubs"), ...files(join(root, "test/fixtures/java/stubs-real"))], { stdio: "pipe" });
  execFileSync("python3", [join(root, "tools/build_mods.py"), join(dir, "stubs"), join(dir, "jars")], { stdio: "pipe" });

  // Fake client: handles 1 = Minecraft, 2 = GuiGraphics, 3 = TitleScreen, 4 = Font.
  const draws: unknown[][] = [];
  const on = new Set<number>();
  const g: Record<string, unknown> = {};
  const m = installModlab(
    {
      table,
      bridge: {
        methods: { [`${MC}.getInstance()L${MC};`]: "b0", [`${GG}.text(${FONT}Ljava/lang/String;III)V`]: "b2" },
        fields: { [`${MC}.font:${FONT}`]: { get: "g1" } },
      },
      ui: false,
    },
    g,
  );
  Object.assign(m.game, {
    b0: () => 1,
    g1: (self: number) => (self === 1 ? 4 : 0),
    b2: (...a: unknown[]) => void draws.push(a),
    setHook: (id: number, v: number) => void (v ? on.add(id) : on.delete(id)),
  });
  m.gameReady();

  const hello = await m.loadJar(readFileSync(join(dir, "jars/hello.jar")), "hello.jar");
  assert.equal(hello.verdict, "WORKS", hello.reason);
  assert.equal(hello.status, "active", hello.reason);
  assert.ok(hello.log.includes("[hello] Live Mods hello mod initialized"), JSON.stringify(hello.log));
  const title = await m.loadJar(readFileSync(join(dir, "jars/hello-title.jar")), "hello-title.jar");
  assert.equal(title.status, "active", `${title.verdict}: ${title.reason}`);
  assert.deepEqual([...on].sort(), [0, 1]);

  for (let i = 0; i < 40; i++) assert.equal(m.fireVoid(0, 1), 0); // Minecraft.tick HEAD, not cancelled
  const log = m.list().find((x) => x.id === "livemods_hello")!.log;
  assert.ok(log.includes("[hello] client ticks: 20") && log.includes("[hello] client ticks: 40"), JSON.stringify(log));

  m.fireVoid(1, 3, 2, 10, 20, 0.5); // TitleScreen.extractRenderState TAIL (self, graphics, mouseX, mouseY, partialTick)
  m.fireVoid(1, 3, 2, 10, 20, 0.5);
  assert.deepEqual(draws, [
    [2, 4, "Live Mods: mod loaded without a rebuild", 4, 4, 0xffffff55 | 0],
    [2, 4, "Live Mods: mod loaded without a rebuild", 4, 4, 0xffffff55 | 0],
  ]);
  const tlog = m.list().find((x) => x.id === "livemods_hello_title")!.log;
  assert.deepEqual(tlog, ["[hello-title] drew on the title screen"]);
});
