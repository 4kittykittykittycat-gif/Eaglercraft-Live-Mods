#!/usr/bin/env bash
# Inspection only (nothing from the kit is executed):
#  1. hashes every zip/jar inside the data-only Setup jar (and its portable-kit.zip);
#  2. clones the kit's source (Radicle) with full history and looks for each of those hashes in it
#     (git log -S), so newer kit files can be tied to a commit of the source that records them;
#  3. prints create-dev usage from the source README / run.sh;
#  4. prints the real 26.2 signatures our test mods and hooks need (javap of the official jar).
#   bash tools/real/kit-inspect.sh <inputs dir>
set -uo pipefail
in=$1
data="$in/Eaglercraft-26.2-u1-Setup.data-only.jar"; [ -f "$data" ] || data="$in/Eaglercraft-26.2-u1-Setup.jar"
w=work/inspect; rm -rf "$w"; mkdir -p "$w"
unzip -q -o "$data" -d "$w/setup"
for z in $(find "$w/setup" -maxdepth 2 -type f -name '*.zip'); do unzip -q -o "$z" -d "$z.d" 2>/dev/null; done
echo "== files inside the kit (zips and jars, with SHA-256)"
find "$w/setup" -type f \( -name '*.zip' -o -name '*.jar' \) -size +10k -exec sha256sum {} \; | sed "s#  $w/setup/#  #" | sort -k2 | tee "$w/hashes.txt"
echo; echo "== portable-kit top level"
(cd "$w/setup" && find . -path '*portable-kit.zip.d*' -maxdepth 4 | sed 's#.*portable-kit.zip.d/##' | sort | head -60)

echo; echo "== source history (Radicle)"
src="$w/src"
if timeout 300 git clone -q https://radicle.jarg.io/rad:z2BWVCwcwTyoQ2veMJLb1eFpMtJDj.git "$src"; then
  git -C "$src" log --format='%h %ad %s' --date=short | head -40
  echo; echo "-- which commits record which kit file hashes"
  while read -r h f; do
    hit=$(git -C "$src" log --all --format='%h %ad' --date=short -S"$h" | tail -1)
    echo "  ${hit:-not in source}  ${h:0:16}  $f"
  done < "$w/hashes.txt"
  echo; echo "-- pinned 26.2 u1 hashes in source"
  for h in fd944e9cabbebbf4bddce8a39e1b233b3c7d0cd4f860f9cae37550a3fcfa8b02 3656a83ed8187e2d859612c566f3aa73e242bf1e4633990c5bb4929e0a846c94 2ba7e3376891c64f8bf57f3687e05b8dbe1971a75475b6825449e5e5f96d71f3; do
    echo "  ${h:0:16}: $(git -C "$src" log --all --format='%h %ad' --date=short -S"$h" | tail -1)"
  done
  echo; echo "-- nettyfix / skeleton mentions"; git -C "$src" grep -nI -iE "nettyfix|skeleton-u1|project-skeleton" HEAD -- . 2>/dev/null | cut -c1-220 | head -30
  echo; echo "-- create-dev / build-standalone usage"
  git -C "$src" grep -nI -hE "create-dev|build-standalone|--jar|--vineflower|--java17|--skeleton|--overlay|--resource|--bundle|--node|--output" HEAD -- '*.md' '*.sh' 2>/dev/null | cut -c1-200 | head -60
  echo; echo "-- run.sh / build scripts"; (cd "$src" && find . -maxdepth 4 -not -path './.git/*' \( -name 'run.sh' -o -name 'build*.sh' -o -name '*.gradle*' -o -name 'pom.xml' \) | head -20)
else
  echo "radicle clone failed"
fi

echo; echo "== real 26.2 signatures (official jar)"
jar="$in/client-26.2.jar"
unzip -l "$jar" | awk '{print $4}' | grep -E '^net/minecraft/client/gui/[A-Za-z]*Graphics[A-Za-z]*\.class$|^net/minecraft/client/gui/Font\.class$|^net/minecraft/client/gui/screens/(TitleScreen|Screen)\.class$'
for c in net.minecraft.client.gui.screens.TitleScreen net.minecraft.client.gui.screens.Screen; do
  echo "-- $c"; javap -cp "$jar" "$c" 2>/dev/null | grep -E "render|extract|class " | head -12
done
g=$(unzip -l "$jar" | awk '{print $4}' | grep -E '^net/minecraft/client/gui/[A-Za-z]*Graphics[A-Za-z]*\.class$' | head -3 | sed 's#/#.#g; s#\.class$##')
for c in $g; do echo "-- $c"; javap -cp "$jar" "$c" 2>/dev/null | grep -E "class |drawString|text\(" | head -12; done
echo "-- net.minecraft.client.Minecraft"; javap -cp "$jar" net.minecraft.client.Minecraft 2>/dev/null | grep -E " tick\(|getInstance|Font font" | head
