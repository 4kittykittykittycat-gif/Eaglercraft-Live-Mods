#!/usr/bin/env bash
# Assembles the 26.2 kit without executing any unverified download:
#   - the patcher CLI is built from the kit's source (Radicle) at a pinned commit (git checks it);
#   - data files (patch bundle, project skeleton, resource overlay, Vineflower, font zips) are taken
#     out of the Setup jar with plain unzip (nothing in it runs) and accepted only if their SHA-256 is
#     recorded in that source commit.
# Source commit 7291975 (2026-10-02) is the last U1.1 commit: it records the U1.1 skeleton
# (project-skeleton-u1-nettyfix.zip) and raises the standalone build timeout to two hours.
#
#   bash tools/real/kit-from-source.sh <Setup jar (data only)> <kit dir>
set -euo pipefail
setup=$1; kit=$2
RID_GIT="https://radicle.jarg.io/rad:z2BWVCwcwTyoQ2veMJLb1eFpMtJDj.git"
COMMIT=7291975
mkdir -p "$kit/inputs"; kit=$(cd "$kit" && pwd)
work=$(mktemp -d)

echo "== kit source at the pinned commit"
src="$work/src"
git clone -q "$RID_GIT" "$src"
git -C "$src" checkout -q --detach "$COMMIT"
full=$(git -C "$src" rev-parse HEAD); [[ $full == $COMMIT* ]] || { echo "FATAL: source commit mismatch: $full"; exit 1; }
echo "source at $full ($(git -C "$src" log -1 --format='%ad %s' --date=short))"
recorded() { git -C "$src" grep -q -I "$1" HEAD -- . ; }

echo "== data files from the Setup jar (unzip only; accepted only if the source records their hash)"
unzip -q -o "$setup" -d "$work/setup"
for z in $(find "$work/setup" -maxdepth 2 -type f -name '*.zip'); do unzip -q -o "$z" -d "$z.d" 2>/dev/null || true; done
pk=$(find "$work/setup" -type d -name 'portable-kit.zip.d' -print -quit); pk=${pk:-$work/setup}
take() { # <path inside the portable kit> <required: 1|0>
  local f="$pk/$1" h
  if [ ! -f "$f" ]; then [ "$2" = 1 ] && { echo "FATAL: $1 missing from the kit"; exit 1; }; return 0; fi
  h=$(sha256sum "$f" | cut -d' ' -f1)
  if recorded "$h"; then mkdir -p "$(dirname "$kit/$1")"; cp "$f" "$kit/$1"; echo "  OK   $1 (${h:0:16}... recorded in source)"
  elif [ "$2" = 1 ]; then echo "FATAL: $1 (${h:0:16}...) is not recorded in source $COMMIT"; exit 1
  else echo "  skip $1 (${h:0:16}... not recorded in source)"; fi
}
take source-patch-bundle.zip 1
skel=$(cd "$pk" && ls project-skeleton*.zip | head -1); take "$skel" 1
take inputs/resource-overlay-normal.zip 1
take inputs/vineflower-1.12.0.jar 1
for f in $(cd "$pk" && find inputs/resources -type f 2>/dev/null); do take "$f" 0; done
for f in inputs/zh-cn-delta-26.2.json; do take "$f" 0; done
for e in sounds music; do  # audio packs carry their own .sha256 next to them; keep both only if they agree
  if [ -f "$pk/inputs/$e.epk" ] && [ "$(sha256sum "$pk/inputs/$e.epk" | cut -d' ' -f1)" = "$(cut -d' ' -f1 "$pk/inputs/$e.epk.sha256")" ]; then
    cp "$pk/inputs/$e.epk" "$pk/inputs/$e.epk.sha256" "$kit/inputs/"; echo "  OK   inputs/$e.epk (matches its .sha256; audio only)"
  fi
done
echo "skeleton=$skel" > "$kit/kit.env"
echo "skeleton_sha256=$(sha256sum "$kit/$skel" | cut -d' ' -f1)" >> "$kit/kit.env"

echo "== patcher CLI built from source"
cli_dir="$src/patcher/java-cli"
ls "$cli_dir"
echo "-- usage text in source (Main.java)"
grep -n -A3 -E '"create-dev|Usage|usage:' "$cli_dir"/src/main/java/com/eaglercraft/patcher/Main.java | cut -c1-240 | head -60 || true
echo "-- README create-dev example"
grep -n -B2 -A14 'run.sh create-dev' "$cli_dir/README.md" | cut -c1-200 | head -40 || true
cd "$cli_dir"
built=0
for b in build.sh build-cli.sh make-cli.sh; do
  if [ -f "$b" ]; then echo "-- bash $b"; bash "$b" 2>&1 | tail -25 && built=1; break; fi
done
if [ $built = 0 ] && [ -f run.sh ]; then echo "-- run.sh --help (builds on demand?)"; bash run.sh --help 2>&1 | tail -25 || true; fi
if [ $built = 0 ] && ls build.gradle* >/dev/null 2>&1; then gradle --no-daemon -q build 2>&1 | tail -25 || true; fi
if [ $built = 0 ] && [ -z "$(find . -name '*java-cli*.jar' -newer "$src/.git/HEAD" -print -quit)" ]; then
  echo "-- plain javac build"
  mkdir -p "$work/cli-classes"
  javac -nowarn -d "$work/cli-classes" $(find src/main/java -name '*.java') 2>&1 | tail -20
  [ -d src/main/resources ] && cp -r src/main/resources/. "$work/cli-classes/"
  (cd "$work/cli-classes" && jar --create --file "$work/eaglercraft-26.2-java-cli.jar" --main-class com.eaglercraft.patcher.Main .)
fi
cli=$(find "$cli_dir" "$work" -name '*java-cli*.jar' -newer "$src/.git/HEAD" -print -quit)
[ -n "$cli" ] || { echo "FATAL: CLI jar not produced"; exit 1; }
cp "$cli" "$kit/eaglercraft-26.2-java-cli.jar"
echo "kit assembled at $kit:"; (cd "$kit" && find . -type f | sort | head -40)
