#!/usr/bin/env bash
# Hooks a compiled game in place: hookgen rewrites the hooked/bridged classes inside <classes dir>, then
# the generated glue (modlab.gen.*) is compiled into the same folder. Run after javac, before TeaVM.
#
#   bash tools/real/hook-classes.sh <classes dir> <hooks.decl.json> <out dir> [teavm-jso jar] [game classpath]
#
# <out dir> gets hooktable.json, bridge.json, report.txt and the generated sources (for the page).
# Without a jso jar, the generated Java is compiled against tools/real/jso-stubs (same annotation
# names and retention as TeaVM's; the stubs never reach TeaVM's classpath).
set -euo pipefail
classes=$(cd "$1" && pwd); decl=$2; out=$3; jso=${4:-}; libs=${5:-}
here=$(cd "$(dirname "$0")/../.." && pwd)
mkdir -p "$out"; out=$(cd "$out" && pwd)
if [ -f "$classes/.modlab-hooked" ]; then echo "hook-classes: $classes is already hooked, skipping"; exit 0; fi
# Keep pristine copies of the classes hookgen rewrites, so a retry starts from vanilla bytes.
pristine="$out/pristine"; rm -rf "$pristine"; mkdir -p "$pristine"; (cd "$classes" && tar cf - .) | (cd "$pristine" && tar xf -)
if [ -z "$jso" ]; then
  rm -rf "$out/jso-stubs" && javac -nowarn -d "$out/jso-stubs" $(find "$here/tools/real/jso-stubs" -name '*.java')
  jso="$out/jso-stubs"
fi
release=$(javac -version 2>&1 | grep '^javac ' | grep -oE '[0-9]+' | head -1)
: > "$out/excluded-bridge.txt"; : > "$out/javac-all.log"
# Our built-in UI (tools/real/ui-src) goes in when the hook list calls into it (javaHooks).
ui=""; python3 -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1])).get("javaHooks") else 1)' "$decl" && ui="$here/tools/real/ui-src"
for attempt in 1 2 3 4 5 6; do
  # Start each attempt clean: pristine classes, and no generated sources/classes of the last attempt
  # (a peer or export it dropped would otherwise still be compiled).
  rm -rf "$classes/modlab" "$out/src"
  (cd "$pristine" && tar cf - .) | (cd "$classes" && tar xf -)
  (cd "$here" && npx tsx tools/hookgen.ts --classes "$classes" --decl "$decl" --out "$out" --backend teavm --in-place --no-js-exports --lenient --exclude-bridge "$out/excluded-bridge.txt" ${libs:+--lib-jars "$libs"})
  # Generated glue + our built-in UI (tools/real/ui-src), compiled into the game classes.
  if javac -nowarn -proc:none --release "$release" -Xmaxerrs 1000 -cp "$classes:$jso${libs:+:$libs}" -d "$classes" $(find "$out/src" $ui -name '*.java') 2> "$out/javac.log"; then
    touch "$classes/.modlab-hooked"
    echo "hook-classes: generated glue compiled into $classes (javac --release $release, jso: $jso, attempt $attempt, $(wc -l < "$out/excluded-bridge.txt") bridge members excluded)"
    exit 0
  fi
  # Bridge exports or peer members Java can't express: exclude them and retry.
  bad=$(python3 - "$out" <<'PY'
import re, sys, pathlib
out = pathlib.Path(sys.argv[1])
gen = out / "src/modlab/gen"
members = dict(l.split(" ", 1) for l in (out / "bridge-members.txt").read_text().splitlines() if " " in l)
cache = {}
bad = set()
# Bridge exports (b/g/s/n<id>) map to members; peer code carries /*@peer key#member*/ markers.
for m in re.finditer(r"modlab/gen/(Exports|E\d+|Hooks|P\d+)\.java:(\d+): error", (out / "javac.log").read_text()):
    f = m.group(1)
    lines = cache.setdefault(f, (gen / f"{f}.java").read_text().splitlines())
    i = int(m.group(2)) - 1
    while i >= 0:
        hm = re.search(r"/\*@hooks ([\d,]+)\*/", lines[i])
        if hm:
            bad.update("hook:" + x for x in hm.group(1).split(",") if x)
            break
        pm = re.search(r"/\*@peer (.+?)\*/", lines[i])
        if pm:
            bad.add("peer:" + pm.group(1))
            break
        bm = re.search(r"public static \S+ ([bgsn]\d+)(?:\$isA\d+)?\(", lines[i]) if f == "Exports" or re.fullmatch(r"E\d+", f) else None
        if bm:
            if bm.group(1) in members: bad.add(members[bm.group(1)])
            break
        i -= 1
print("\n".join(sorted(bad)))
PY
)
  { echo "== attempt $attempt"; head -400 "$out/javac.log"; } >> "$out/javac-all.log"
  if [ -z "$bad" ]; then echo "hook-classes: javac failed outside the bridge:"; head -40 "$out/javac.log"; exit 1; fi
  echo "$bad" >> "$out/excluded-bridge.txt"
  echo "hook-classes: excluding $(echo "$bad" | wc -l) bridge member(s) Java can't call; retrying"
done
echo "hook-classes: still failing after retries"; head -40 "$out/javac.log"; exit 1
