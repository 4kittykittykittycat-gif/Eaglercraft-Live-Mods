#!/usr/bin/env bash
# Prototype: unmodified Minecraft 26.3 + Fabric + Fabric API + Mod Menu on CheerpJ 5 (Java 25, JIT to JS/Wasm)
# in headless Chrome. Milestone 1 = everything up to LWJGL native init (no wasm LWJGL yet), timed against native Java.
set -uo pipefail
VER="${CJ_VERSION:-fabric:26.3}"; MINUTES="${CJ_MINUTES:-45}"
HERE="$(cd "$(dirname "$0")" && pwd)"; REPO="$(cd "$HERE/../.." && pwd)"
W="$HOME/cj"; WEB="$W/web"; MC="$WEB/mc"; OUT="$W/out"; RES="$W/results"
mkdir -p "$OUT" "$WEB"; : >"$OUT/SUMMARY.txt"
log(){ echo "[$(date -u +%H:%M:%S)] $*" | tee -a "$OUT/SUMMARY.txt"; }

EH="$(git -C "$REPO" config --get http.https://github.com/.extraheader || true)"
publish(){
  rm -rf "$RES"; mkdir -p "$RES"; cp "$OUT"/*.txt "$OUT"/*.png "$RES"/ 2>/dev/null
  [ -f "$OUT/console.log" ] && tail -n 2000 "$OUT/console.log" >"$RES/console-tail.txt"
  echo "updated $(date -u)" >"$RES/UPDATED.txt"; [ -n "$EH" ] || return 0
  (cd "$RES" && git init -q && git checkout -q -b cheerpj-results && git add -A \
   && git -c user.name=gexmc-bot -c user.email=gexmc@users.noreply.github.com commit -qm "cheerpj results" \
   && git -c http.https://github.com/.extraheader="$EH" push -qf "https://github.com/$GITHUB_REPOSITORY.git" HEAD:cheerpj-results) >/dev/null 2>&1 || true
}
( while sleep 120; do publish; done ) & trap 'publish' EXIT

log "1/5 Java 25 + Minecraft $VER"
JDK="$W/jdk"; mkdir -p "$JDK"
curl -fsSL --retry 5 "https://api.adoptium.net/v3/binary/latest/25/ga/linux/x64/jdk/hotspot/normal/eclipse" | tar -xz -C "$JDK" --strip-components=1
python3 -m pip install -q --user --break-system-packages portablemc >/dev/null 2>&1 || python3 -m pip install -q --user portablemc >/dev/null 2>&1
PMC="$(python3 -m site --user-base)/bin/portablemc"
for i in 1 2 3; do "$PMC" --main-dir "$MC" start "$VER" --dry >"$OUT/install.txt" 2>&1 && break; sleep 10; done
mkdir -p "$MC/mods"
python3 - "$MC/mods" "${VER#fabric:}" <<'EOF' | tee -a "$OUT/SUMMARY.txt"
import json,sys,urllib.parse,urllib.request
for slug in ("fabric-api","modmenu"):
    q=urllib.parse.urlencode({"loaders":'["fabric"]',"game_versions":json.dumps([sys.argv[2]])})
    vs=json.load(urllib.request.urlopen(urllib.request.Request(f"https://api.modrinth.com/v2/project/{slug}/version?{q}",headers={"User-Agent":"gexmc-test/1.0"})))
    f=next((x for x in vs[0]["files"] if x["primary"]),vs[0]["files"][0]); urllib.request.urlretrieve(f["url"],f"{sys.argv[1]}/{f['filename']}"); print("   mod",f["filename"])
EOF

log "2/5 capture the exact launch command (fake JVM that records its arguments)"
cat >"$W/fakejava" <<EOF
#!/usr/bin/env bash
[ \$# -le 2 ] && exec "$JDK/bin/java" "\$@"
printf '%s\n' "\$@" >"$W/args.txt"; exit 0
EOF
chmod +x "$W/fakejava"
"$PMC" --main-dir "$MC" start "$VER" --jvm "$W/fakejava" --disable-multiplayer >"$OUT/capture.txt" 2>&1
[ -s "$W/args.txt" ] || { log "FAIL: no args captured"; tail -20 "$OUT/capture.txt" | tee -a "$OUT/SUMMARY.txt"; exit 1; }
log "   $(wc -l <"$W/args.txt") args captured"

log "3/5 native Java baseline (same command, real HotSpot, 4 minutes max, no display)"
s=$(date +%s); mapfile -t A <"$W/args.txt"; (cd "$MC" && timeout 240 "$JDK/bin/java" "${A[@]}") >"$OUT/native.txt" 2>&1
log "   native: $(grep -m1 -oE 'Loading [0-9]+ mods' "$OUT/native.txt") | $(grep -m1 -oE 'Datafixer optimizations took [0-9]+ milliseconds' "$OUT/native.txt") | $(( $(date +%s)-s ))s total"

log "4/5 build the CheerpJ page"; cp "$W/args.txt" "$OUT/args.txt"
mkdir -p "$WEB/wrap" && "$JDK/bin/javac" -d "$WEB/wrap" "$HERE/Wrap.java" && mkdir -p "$W/patched" && "$JDK/bin/javac" -nowarn --release 8 -d "$W/patched" -cp "$(grep -A1 -x -e -cp "$W/args.txt" | tail -1)" $(find "$HERE/patches" -name "*.java") 2>&1 | tail -5 | tee -a "$OUT/SUMMARY.txt"; FLJ=$(ls "$MC"/libraries/net/fabricmc/fabric-loader/*/fabric-loader-*.jar | head -1); python3 "$HERE/repack.py" "$FLJ" "$W/patched" | tee -a "$OUT/SUMMARY.txt" && log "   patched $(find "$W/patched" -name "*.class" | wc -l) classes into $(basename "$FLJ")" && (cd "$WEB/wrap" && "$JDK/bin/jar" cf ../wrap.jar .)
python3 "$HERE/mkpage.py" "$W/args.txt" "$MC" "$WEB" "$HERE/page.html" | tee -a "$OUT/SUMMARY.txt"

log "5/5 run in headless Chrome for up to $MINUTES min"
cd "$W" && npm init -y >/dev/null 2>&1 && npm i http-server playwright@1 >"$OUT/npm.txt" 2>&1 && npx playwright install --with-deps chromium >>"$OUT/npm.txt" 2>&1 || log "   npm/playwright install failed (npm.txt)"
cp "$HERE/drive.mjs" "$W/drive.mjs"
(npx http-server "$WEB" -p 8080 -s --cors >/dev/null 2>&1 &) ; sleep 3
timeout $(( MINUTES*60 + 60 )) node "$W/drive.mjs" "http://127.0.0.1:8080/index.html" "$OUT" "$MINUTES" >"$OUT/drive.txt" 2>&1; log "   drive: $(tail -3 "$OUT/drive.txt" | tr "\n" " " | cut -c1-300)"
log "   cheerpj: $(grep -m1 -oE 'Loading [0-9]+ mods' "$OUT/console.log") | $(grep -m1 -oE 'Datafixer optimizations took [0-9]+ milliseconds' "$OUT/console.log")"
log "   last java lines:"; grep -vE '^\s*$' "$OUT/console.log" | tail -8 | cut -c1-220 | tee -a "$OUT/SUMMARY.txt"
exit 0
