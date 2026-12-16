#!/usr/bin/env bash
# Real Minecraft 26.3 + Fabric + Fabric API + Mod Menu, unmodified, running inside gex
# (Linux x86-64 -> WebAssembly), on a GitHub Actions runner with no one at the keyboard.
#
# Publishes only text logs and PNG screenshots to the `gexmc-results` branch, every 2 minutes,
# so progress can be read without logging in. Minecraft itself is never committed.
set -uo pipefail

GEX_COMMIT=8a4043c91a9ef82772c6d3152c8c0862822daf7f
VER="${GEXMC_VERSION:-fabric:26.3}"
MC_MINUTES="${GEXMC_MINUTES:-150}"

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
W="$HOME/gexmc"
GEX="$W/gex"
GEXC="$W/bin/gexc"
JDK="$W/jdk25"
MC="$W/mc"
GL="$W/gexgl"
OUT="$W/out"
RES="$W/results"
mkdir -p "$W" "$OUT" "$W/frames"
: >"$OUT/SUMMARY.txt"

log() { echo "[$(date -u +%H:%M:%S)] $*" | tee -a "$OUT/SUMMARY.txt"; }
T0=$(date +%s)
el() { echo "$(( $(date +%s) - T0 ))s"; }

# ---------------------------------------------------------------- publishing
EH="$(git -C "$REPO" config --get http.https://github.com/.extraheader || true)"
REMOTE="https://github.com/${GITHUB_REPOSITORY:-local/local}.git"
publish() {
    rm -rf "$RES"; mkdir -p "$RES"
    cp "$OUT"/*.txt "$RES"/ 2>/dev/null; [ -f "$OUT/monitor.txt" ] && tail -n 400 "$OUT/monitor.txt" >"$RES/monitor.txt"
    [ -f "$OUT/mc.log" ] && tail -n 1500 "$OUT/mc.log" >"$RES/mc-log-tail.txt"
    [ -f "$OUT/mc.log" ] && grep -E '\[gex\] fps|Loading [0-9]+ mods|OpenGL|GL_|Backend library|Exception|Error|Caused by|Setting user|Sound engine|Created: ' "$OUT/mc.log" | tail -n 300 >"$RES/mc-highlights.txt"
    for f in "$MC"/crash-reports/*.txt "$MC"/hs_err*.log "$W"/hs_err*.log; do [ -f "$f" ] && cp "$f" "$RES/"; done
    ls -t "$W"/frames/*.ppm 2>/dev/null | tail -n +4 | xargs -r rm -f
    i=0
    for f in $(ls -t "$W"/frames/*.ppm 2>/dev/null | head -3); do
        python3 "$HERE/ppm2png.py" "$f" "$RES/frame-latest-$i.png" 2>>"$RES/ppm-errors.txt"; i=$((i+1))
    done
    [ -f "$OUT/first-frame.ppm" ] && python3 "$HERE/ppm2png.py" "$OUT/first-frame.ppm" "$RES/frame-first.png" 2>/dev/null
    echo "updated $(date -u) elapsed $(el)" >"$RES/UPDATED.txt"
    [ -n "$EH" ] || return 0
    (cd "$RES" && git init -q && git checkout -q -b gexmc-results \
        && git -c user.name=gexmc-bot -c user.email=gexmc@users.noreply.github.com add -A \
        && git -c user.name=gexmc-bot -c user.email=gexmc@users.noreply.github.com commit -qm "gexmc results $(date -u +%FT%TZ)" \
        && git -c http.https://github.com/.extraheader="$EH" push -qf "$REMOTE" HEAD:gexmc-results) >/dev/null 2>&1 || true
}
(
    while sleep 120; do
        # keep the very first frame the game ever drew
        if [ ! -f "$OUT/first-frame.ppm" ]; then
            f=$(ls -tr "$W"/frames/*.ppm 2>/dev/null | head -1); [ -n "$f" ] && cp "$f" "$OUT/first-frame.ppm"
        fi
        publish
    done
) &
PUBLISHER=$!
trap 'publish; kill $PUBLISHER 2>/dev/null' EXIT

# ---------------------------------------------------------------- resource monitor
(
    last=0
    while sleep 10; do
        ma=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
        sw=$(free -m | awk '/Swap/{print $3"/"$2}')
        dk=$(df -m --output=avail "$HOME" | tail -1)
        cg=$(du -sm "$HOME/.cache/gex" 2>/dev/null | cut -f1)
        top=$(ps -eo rss=,comm= --sort=-rss | head -3 | awk '{printf "%s:%dM ", $2, $1/1024}')
        line="$(date -u +%H:%M:%S) memavail=${ma}M swap=${sw}M diskfree=${dk}M gexcache=${cg}M top: $top"
        echo "$line" >>"$OUT/monitor.txt"
        echo "[mon] $line"
        if [ "$ma" -lt 2000 ] && [ $(( $(date +%s) - last )) -gt 60 ]; then last=$(date +%s); publish; fi
    done
) &
log "runner: $(nproc) cores, $(free -g | awk '/Mem/{print $2}') GB, $(. /etc/os-release; echo $PRETTY_NAME)"

# ---------------------------------------------------------------- 1. packages
log "1/7 packages + 40 GB extra swap"
sw=/mnt/gexmc.swap; [ -w /mnt ] || sudo test -d /mnt || sw=/gexmc.swap
sudo fallocate -l 40G "$sw" && sudo chmod 600 "$sw" && sudo mkswap -q "$sw" >/dev/null && sudo swapon "$sw" || log "   (no extra swap)"
log "   $(free -g | awk '/Mem/{print "ram "$2"G"} /Swap/{print "swap "$2"G"}' | tr '\n' ' ') disk free $(df -h --output=avail "$HOME" | tail -1)"
export DEBIAN_FRONTEND=noninteractive
sudo apt-get update -qq >/dev/null 2>&1
sudo apt-get install -y -qq clang lld cmake ninja-build pkg-config python3 curl \
    libgl-dev libegl-dev libgles-dev libegl-mesa0 libgl1-mesa-dri libglx-mesa0 \
    libwayland-client0 libwayland-egl1 libwayland-cursor0 libxkbcommon0 >"$OUT/apt.txt" 2>&1 \
    || log "apt had errors (see apt.txt)"

# ---------------------------------------------------------------- 2. gex
log "2/7 gex @ ${GEX_COMMIT:0:8} ($(el))"
if [ ! -d "$GEX/guest/gl" ]; then
    rm -rf "$GEX"
    git clone -q https://github.com/HeyPuter/gex "$GEX" && git -C "$GEX" checkout -q "$GEX_COMMIT"
    git -C "$GEX" apply "$HERE/gex.patch" && log "   patch applied"
fi
if [ ! -x "$GEXC" ]; then
    (cd "$GEX" && cargo build --release -p gexc --features x86 --target-dir target/x86) >"$OUT/gex-build.txt" 2>&1 \
        || (cd "$GEX" && RUSTUP_TOOLCHAIN=stable cargo build --release -p gexc --features x86 --target-dir target/x86) >>"$OUT/gex-build.txt" 2>&1
    mkdir -p "$W/bin" && cp "$GEX/target/x86/release/gexc" "$GEXC" 2>/dev/null
else
    log "   gexc from cache"
fi
[ -x "$GEXC" ] || { log "FAIL: gexc did not build"; tail -40 "$OUT/gex-build.txt" | tee -a "$OUT/SUMMARY.txt"; exit 1; }
log "   gexc ok ($(el))"

# ---------------------------------------------------------------- 3. guest GL driver
log "3/7 guest GL driver (gexgl -> host GPU through /dev/gex-gl)"
mkdir -p "$GL"
gcc -shared -fPIC -O2 -fno-math-errno -o "$GL/libGLESv2.so.2" -Wl,-soname,libGLESv2.so.2 \
    "$GEX/guest/gl/gexgl.c" -ldl >"$OUT/gexgl-build.txt" 2>&1 || { log "FAIL: gexgl"; exit 1; }
(cd "$GL" && ln -f libGLESv2.so.2 libEGL.so.1 && ln -f libGLESv2.so.2 libGL.so.1 \
    && ln -sf libGL.so.1 libGL.so && ln -sf libEGL.so.1 libEGL.so && ln -sf libGLESv2.so.2 libGLESv2.so \
    && ln -sf libGL.so.1 libOpenGL.so.0)
cat >"$W/glver.c" <<'EOF'
#include <EGL/egl.h>
#include <stdio.h>
extern const unsigned char *glGetString(unsigned int);
int main(void){EGLDisplay d=eglGetDisplay(EGL_DEFAULT_DISPLAY);
 if(!eglInitialize(d,0,0)||!eglBindAPI(EGL_OPENGL_API))return 1;
 const EGLint ca[]={EGL_SURFACE_TYPE,EGL_PBUFFER_BIT,EGL_RENDERABLE_TYPE,EGL_OPENGL_BIT,EGL_RED_SIZE,8,EGL_GREEN_SIZE,8,EGL_BLUE_SIZE,8,EGL_NONE};
 EGLConfig c=0;EGLint n=0;if(!eglChooseConfig(d,ca,&c,1,&n)||!n)return 2;
 const EGLint core[]={EGL_CONTEXT_MAJOR_VERSION,3,EGL_CONTEXT_MINOR_VERSION,3,EGL_CONTEXT_OPENGL_PROFILE_MASK,1,EGL_NONE};
 const EGLint sa[]={EGL_WIDTH,8,EGL_HEIGHT,8,EGL_NONE};
 EGLContext x=eglCreateContext(d,c,EGL_NO_CONTEXT,core);EGLSurface s=eglCreatePbufferSurface(d,c,sa);
 if(x==EGL_NO_CONTEXT||s==EGL_NO_SURFACE||!eglMakeCurrent(d,s,s,x))return 3;
 printf("GL_VERSION %s\nGL_RENDERER %s\nGLSL %s\n",glGetString(0x1F02),glGetString(0x1F01),glGetString(0x8B8C));return 0;}
EOF
gcc -O2 -o "$W/glver" "$W/glver.c" -L"$GL" -lEGL >>"$OUT/gexgl-build.txt" 2>&1
timeout 300 "$GEXC" run --gl --sysroot / --env LD_LIBRARY_PATH="$GL" "$W/glver" >"$OUT/gl-smoke.txt" 2>&1
log "   gl smoke (exit $?): $(grep -E '^GL' "$OUT/gl-smoke.txt" | tr '\n' ' ')"

# ---------------------------------------------------------------- 4. Java 25
log "4/7 Temurin 25 ($(el))"
if [ ! -x "$JDK/bin/java" ]; then
    curl -fsSL --retry 5 -o "$W/jdk.tgz" "https://api.adoptium.net/v3/binary/latest/25/ga/linux/x64/jdk/hotspot/normal/eclipse"
    mkdir -p "$JDK" && tar -xzf "$W/jdk.tgz" -C "$JDK" --strip-components=1 && rm -f "$W/jdk.tgz"
fi
"$JDK/bin/java" -version 2>&1 | head -1 | tee -a "$OUT/SUMMARY.txt"

# ---------------------------------------------------------------- 5. Minecraft + Fabric + mods
log "5/7 Minecraft $VER + Fabric API + Mod Menu ($(el))"
python3 -m pip install -q --user --break-system-packages portablemc >"$OUT/pip.txt" 2>&1 || python3 -m pip install -q --user portablemc >>"$OUT/pip.txt" 2>&1
PMC="$(python3 -m site --user-base)/bin/portablemc"; [ -x "$PMC" ] || PMC=portablemc
"$PMC" --version | head -1 | tee -a "$OUT/SUMMARY.txt"
ok=0
for i in 1 2 3; do "$PMC" --main-dir "$MC" start "$VER" --dry >"$OUT/mc-install.txt" 2>&1 && { ok=1; break; }; sleep 10; done
[ $ok = 1 ] || { log "FAIL: install"; tail -30 "$OUT/mc-install.txt" | tee -a "$OUT/SUMMARY.txt"; exit 1; }
GAMEVER="${VER#fabric:}"
log "   installed: $(ls "$MC/versions" | tr '\n' ' ')"
mkdir -p "$MC/mods"
python3 - "$MC/mods" "$GAMEVER" <<'EOF' 2>&1 | tee -a "$OUT/SUMMARY.txt"
import json, sys, urllib.parse, urllib.request
mods, gv = sys.argv[1], sys.argv[2]
for slug in ("fabric-api", "modmenu"):
    q = urllib.parse.urlencode({"loaders": '["fabric"]', "game_versions": json.dumps([gv])})
    req = urllib.request.Request(f"https://api.modrinth.com/v2/project/{slug}/version?{q}", headers={"User-Agent": "gexmc-test/1.0"})
    try:
        vs = json.load(urllib.request.urlopen(req, timeout=60))
        f = next(x for x in vs[0]["files"] if x["primary"]) if vs and any(x["primary"] for x in vs[0]["files"]) else vs[0]["files"][0]
        urllib.request.urlretrieve(f["url"], f"{mods}/{f['filename']}")
        print(f"   mod {slug}: {f['filename']}")
    except Exception as e:
        print(f"   mod {slug}: NOT AVAILABLE for {gv} ({e!r})")
EOF
cat >"$MC/options.txt" <<'EOF'
renderDistance:2
simulationDistance:5
maxFps:30
enableVsync:false
particles:2
entityShadows:false
renderClouds:"false"
biomeBlendRadius:0
onboardAccessibility:false
skipMultiplayerWarning:true
tutorialStep:none
joinedFirstServer:true
soundCategory_master:0.0
guiScale:2
EOF

# ---------------------------------------------------------------- 6. java inside gex, sanity
cat >"$W/java-in-gex" <<EOF
#!/usr/bin/env bash
export GEX_PROVIDERS=0 GEX_PPM_EVERY=\${GEX_PPM_EVERY:-4}
exec "$GEXC" run --fjit --mem64 --gl --sysroot / \\
  --wayland /tmp/wayland-0 --wayland-size 854x480 --wayland-out "$W/frames/frame" \\
  --env PATH="$W/nobin" --env HOME="$HOME" --env LANG=C.UTF-8 \\
  --env SDL_VIDEODRIVER=wayland --env XDG_SESSION_TYPE=wayland \\
  --env LD_LIBRARY_PATH="$GL" --env SDL_VIDEO_EGL_DRIVER="$GL/libEGL.so.1" --env SDL_VIDEO_GL_DRIVER="$GL/libGL.so.1" \\
  --env ALSOFT_DRIVERS=null \\
  "$JDK/bin/java" -Xmx3g -Xss1m -XX:+IgnoreUnrecognizedVMOptions -XX:ReservedCodeCacheSize=64m -XX:-UseCodeCacheFlushing -XX:+UseSerialGC -XX:TieredStopAtLevel=1 -XX:+UnlockDiagnosticVMOptions -XX:-UseAES -XX:-UseAESIntrinsics -XX:-UseAESCTRIntrinsics -XX:-UseGHASHIntrinsics \\
  -XX:-BytecodeVerificationRemote -XX:-BytecodeVerificationLocal \\
  -Dorg.lwjgl.opengl.libname="$GL/libGL.so.1" -Dorg.lwjgl.egl.libname="$GL/libEGL.so.1" "\$@"
EOF
chmod +x "$W/java-in-gex"; mkdir -p "$W/nobin"
log "6/7 java -version inside gex ($(el))"
s=$(date +%s); timeout 600 "$W/java-in-gex" -version >"$OUT/java-in-gex.txt" 2>&1
log "   exit $? in $(( $(date +%s) - s ))s: $(grep -i 'version' "$OUT/java-in-gex.txt" | head -1)"

# ---------------------------------------------------------------- 7. the game
log "7/7 launching Minecraft in gex (up to ${MC_MINUTES} min) ($(el))"
s=$(date +%s)
timeout "${MC_MINUTES}m" "$PMC" --main-dir "$MC" -v start "$VER" --jvm "$W/java-in-gex" --disable-multiplayer >"$OUT/mc.log" 2>&1
rc=$?
log "   game exited $rc after $(( $(date +%s) - s ))s (124 = still running at the time limit)"
log "   $(grep -cE '^\[gex\] fps' "$OUT/mc.log") fps reports; last: $(grep -E '^\[gex\] fps' "$OUT/mc.log" | tail -1)"
log "   $(grep -m1 -E 'Loading [0-9]+ mods' "$OUT/mc.log")"
log "   frames written: $(ls "$W/frames" | wc -l) (newest kept)"
ls "$MC"/crash-reports/ 2>/dev/null | sed 's/^/   crash report: /' | tee -a "$OUT/SUMMARY.txt"
exit 0
