#!/usr/bin/env bash
# Fast checks against the official 26.2 jar (no client build, ~2 min):
#   1. javap of the game GUI API our in-game screens use (signatures only);
#   2. compile our in-game UI sources (tools/real/ui-src) against the official jar;
#   3. download a few real mods from Modrinth (hash-checked) and list what each touches.
# Prints text only; nothing from Minecraft or the mods is published.
set -uo pipefail
out=${1:-api-out}; mkdir -p "$out" work/apimods
jar=work/inputs/client-26.2.jar

echo "== javap (public/protected API)" > "$out/javap.txt"
for c in net.minecraft.client.gui.screens.Screen net.minecraft.client.gui.screens.TitleScreen net.minecraft.client.gui.screens.PauseScreen \
  net.minecraft.client.gui.screens.packs.PackSelectionScreen net.minecraft.client.gui.screens.packs.TransferableSelectionList 'net.minecraft.client.gui.screens.packs.TransferableSelectionList$PackEntry' \
  net.minecraft.client.gui.components.Button 'net.minecraft.client.gui.components.Button$Builder' 'net.minecraft.client.gui.components.Button$OnPress' \
  net.minecraft.client.gui.components.AbstractWidget net.minecraft.client.gui.components.AbstractButton \
  net.minecraft.client.gui.components.ObjectSelectionList 'net.minecraft.client.gui.components.ObjectSelectionList$Entry' \
  net.minecraft.client.gui.components.AbstractSelectionList 'net.minecraft.client.gui.components.AbstractSelectionList$Entry' \
  net.minecraft.client.gui.components.StringWidget net.minecraft.client.gui.components.MultiLineTextWidget net.minecraft.client.gui.components.Renderable \
  net.minecraft.client.gui.components.events.GuiEventListener net.minecraft.client.gui.components.events.ContainerEventHandler \
  net.minecraft.client.gui.GuiGraphicsExtractor net.minecraft.client.gui.Font net.minecraft.network.chat.Component net.minecraft.network.chat.MutableComponent \
  net.minecraft.network.chat.CommonComponents net.minecraft.network.chat.contents.TranslatableContents net.minecraft.ChatFormatting \
  net.minecraft.client.gui.layouts.HeaderAndFooterLayout net.minecraft.client.gui.layouts.LinearLayout net.minecraft.client.gui.layouts.GridLayout \
  net.minecraft.client.input.MouseButtonEvent net.minecraft.client.input.KeyEvent net.minecraft.client.Minecraft net.minecraft.util.CommonColors \
  net.minecraft.client.gui.components.Tooltip net.minecraft.resources.Identifier net.minecraft.client.gui.screens.ConfirmScreen net.minecraft.client.gui.Gui \
  net.minecraft.server.packs.PackResources net.minecraft.server.packs.AbstractPackResources net.minecraft.server.packs.PackType net.minecraft.server.packs.PackLocationInfo \
  net.minecraft.server.packs.PackSelectionConfig net.minecraft.server.packs.repository.Pack 'net.minecraft.server.packs.repository.Pack$ResourcesSupplier' 'net.minecraft.server.packs.repository.Pack$Position' \
  net.minecraft.server.packs.repository.PackRepository net.minecraft.server.packs.repository.RepositorySource net.minecraft.server.packs.repository.PackSource \
  net.minecraft.server.packs.resources.IoSupplier net.minecraft.server.packs.metadata.MetadataSectionType 'net.minecraft.server.packs.PackResources$ResourceOutput' \
  net.minecraft.server.packs.metadata.pack.PackMetadataSection net.minecraft.server.packs.repository.KnownPack \
  net.minecraft.world.item.ItemStack 'net.minecraft.world.item.Item$TooltipContext' net.minecraft.world.item.TooltipFlag net.minecraft.client.KeyMapping net.minecraft.locale.Language \
  net.minecraft.client.multiplayer.ClientPacketListener net.minecraft.client.gui.screens.ChatScreen net.minecraft.client.gui.components.ChatComponent \
  net.minecraft.client.player.LocalPlayer net.minecraft.client.gui.components.CommandSuggestions net.minecraft.commands.SharedSuggestionProvider \
  net.minecraft.client.multiplayer.ClientSuggestionProvider net.minecraft.commands.CommandBuildContext net.minecraft.client.multiplayer.chat.ChatListener net.minecraft.client.gui.Hud \
  net.minecraft.client.gui.components.AbstractScrollArea net.minecraft.client.gui.components.AbstractContainerWidget net.minecraft.client.gui.components.EditBox \
  com.mojang.blaze3d.platform.NativeImage net.minecraft.client.renderer.texture.DynamicTexture net.minecraft.client.renderer.texture.TextureManager net.minecraft.client.renderer.RenderPipelines; do
  echo "--- $c" >> "$out/javap.txt"; javap -protected -cp "$jar" "$c" >> "$out/javap.txt" 2>&1
done
# Private members our Java hooks target (ModPacks: PackRepository.discoverAvailable), and the pack
# metadata type ModPacks' supplier receives.
for c in net.minecraft.server.packs.repository.PackRepository 'net.minecraft.server.packs.repository.Pack$Metadata'; do
  echo "--- private $c" >> "$out/javap.txt"; javap -p -cp "$jar" "$c" >> "$out/javap.txt" 2>&1
done
# Game libraries used by client commands (brigadier): signatures only, after the libraries are fetched below.
javap_libs() {
  for c in com.mojang.brigadier.CommandDispatcher com.mojang.brigadier.ParseResults com.mojang.brigadier.exceptions.CommandSyntaxException \
    com.mojang.brigadier.builder.LiteralArgumentBuilder com.mojang.brigadier.builder.RequiredArgumentBuilder com.mojang.brigadier.builder.ArgumentBuilder \
    com.mojang.brigadier.tree.CommandNode com.mojang.brigadier.tree.RootCommandNode com.mojang.brigadier.context.CommandContext com.mojang.brigadier.Command; do
    echo "--- $c" >> "$out/javap.txt"; javap -protected -cp "$(ls work/libs/*.jar | tr '\n' ':')" "$c" >> "$out/javap.txt" 2>&1
  done
}
# Local variable tables in the game's classes (mods' @Local / locals capture resolve against them).
for c in net.minecraft.client.MouseHandler net.minecraft.client.gui.Gui net.minecraft.client.KeyboardHandler; do
  echo "--- LVT $c: $(javap -l -p -cp "$jar" "$c" 2>/dev/null | grep -c LocalVariableTable) LocalVariableTable(s), $(javap -v -p -cp "$jar" "$c" 2>/dev/null | grep -c StackMapTable) StackMapTable(s)" >> "$out/javap.txt"
done
javap -l -p -c -cp "$jar" net.minecraft.client.MouseHandler 2>/dev/null | awk '/onScroll\(/,/^$/' | grep -A40 "LocalVariableTable" | head -30 >> "$out/javap.txt"
wc -l "$out/javap.txt"

echo "== compile tools/real/ui-src against the official jar (with the hook list's widening applied)" | tee "$out/ui-compile.txt"
if [ -n "$(find tools/real/ui-src -name '*.java' 2>/dev/null)" ]; then
  rm -rf work/ui-classes work/jso work/widened && mkdir -p work/widened
  javac -nowarn -d work/jso $(find tools/real/jso-stubs -name '*.java')
  # The classes tools/real/hooks.decl.json touches, hooked/widened exactly as the real build does.
  for c in $(python3 -c 'import json;d=json.load(open("tools/real/hooks.decl.json"));print(" ".join(sorted({h["owner"] for h in d["hooks"]+d.get("javaHooks",[])}|set(d["classes"])|set(d.get("widen",{})))))'); do
    (cd work/widened && unzip -q -o "$OLDPWD/$jar" "$c.class")
  done
  npx tsx tools/hookgen.ts --classes work/widened --decl tools/real/hooks.decl.json --out work/widened-out --backend teavm --in-place --no-js-exports >> "$out/ui-compile.txt" 2>&1
  # The game's libraries (brigadier, DFU, ...) from Mojang's version file, SHA-1 checked.
  mkdir -p work/libs
  python3 - work/inputs/26.2.json work/libs <<'PY'
import json, sys, hashlib, urllib.request, os
d = json.load(open(sys.argv[1]))
for lib in d.get("libraries", []):
    a = (lib.get("downloads") or {}).get("artifact")
    if not a or "natives" in lib.get("name", ""): continue
    path = os.path.join(sys.argv[2], os.path.basename(a["path"]))
    if not os.path.exists(path):
        data = urllib.request.urlopen(a["url"]).read()
        if hashlib.sha1(data).hexdigest() != a["sha1"]: raise SystemExit("bad sha1 " + a["url"])
        open(path, "wb").write(data)
PY
  javap_libs
  libs=$(ls work/libs/*.jar | tr '\n' ':')
  javac -nowarn -proc:none --release 25 -cp "work/widened:$jar:work/jso:$libs" -d work/ui-classes $(find tools/real/ui-src work/widened-out/src -name '*.java') >> "$out/ui-compile.txt" 2>&1 \
    && echo "UI COMPILE OK" | tee -a "$out/ui-compile.txt" || echo "UI COMPILE FAILED" | tee -a "$out/ui-compile.txt"
else echo "(no sources yet)" >> "$out/ui-compile.txt"; fi

echo "== real mods from Modrinth (fabric, 26.2)" | tee "$out/mods.txt"
# The mods the real build compiles hooks for (tools/real/mods.txt), unless MODS names others.
MODS=${MODS:-$(grep -vE '^\s*(#|$)' tools/real/mods.txt | tr '\n' ' ')}
[ -n "${MODS:-}" ] && python3 -I tools/real/modrinth-fetch.py work/apimods $MODS | tee -a "$out/mods.txt"
# Our feature test mod, generated against the official jar (tools/real/features-mod.ts).
bash tools/real/features-mod.sh "$jar" work/apimods/livemods-features.jar "$out/features.txt" 2>&1 | tail -15 | tee -a "$out/mods.txt"
npx tsx tools/mod-refs.ts work/apimods --json "$out/mod-refs.json" > "$out/mod-refs.txt" 2>&1; tail -n +1 "$out/mod-refs.txt" | grep -E "^===|^game:|^depends" 

echo "== preview: hook list + bridge for these mods, through the real hook step, on the official classes" | tee "$out/preview.txt"
if [ -s "$out/mod-refs.json" ]; then
  rm -rf work/allclasses && mkdir -p work/allclasses && (cd work/allclasses && unzip -q -o "$OLDPWD/$jar" '*.class')
  # With the official classes: locals at hook sites line up by name with the patched client's.
  npx tsx tools/real/decl-from-refs.ts tools/real/hooks.decl.json "$out/mod-refs.json" "$out/hooks.mods.decl.json" work/allclasses >> "$out/preview.txt" 2>&1
  libs=$(ls work/libs/*.jar 2>/dev/null | tr '\n' ':')
  bash tools/real/hook-classes.sh work/allclasses "$out/hooks.mods.decl.json" work/full-out "" "$libs" >> "$out/preview.txt" 2>&1 && echo "PREVIEW OK" | tee -a "$out/preview.txt" || echo "PREVIEW FAILED" | tee -a "$out/preview.txt"
  grep -cE "^hooked " work/full-out/report.txt | sed 's/^/hooked methods: /' >> "$out/preview.txt"
  grep -cE "^skipped " work/full-out/report.txt | sed 's/^/skipped entries: /' >> "$out/preview.txt"
  python3 -c "import json;b=json.load(open('work/full-out/bridge.json'));print('bridge methods:',len(b['methods']),'fields:',len(b['fields']))" >> "$out/preview.txt"
  cp work/full-out/report.txt "$out/preview-report.txt" 2>/dev/null || true
  cp work/full-out/javac-all.log "$out/preview-javac.txt" 2>/dev/null || true
  # Verdicts as the browser will give them: against the previewed bridge and hooks.
  [ -f work/full-out/hooktable.json ] && npx tsx tools/mod-refs.ts work/apimods --table work/full-out/hooktable.json --json "$out/mod-refs-live.json" > "$out/mod-refs-live.txt" 2>&1 && grep -E "^===" "$out/mod-refs-live.txt" | tee -a "$out/preview.txt"
  tail -5 "$out/preview.txt"
  # Headless smoke run: the real jars in the page runtime against the previewed table, with a stand-in game.
  [ -f work/full-out/hooktable.json ] && timeout 600 npx tsx tools/real/headless-run.ts work/apimods work/full-out/hooktable.json work/full-out/bridge.json > "$out/headless.txt" 2>&1; tail -3 "$out/headless.txt"
fi
