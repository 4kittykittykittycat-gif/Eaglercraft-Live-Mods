#!/usr/bin/env bash
# Assembles the 26.2 kit without executing any unverified download:
#   - the patcher CLI is built from the kit's source at the pinned commit (git checks the commit hash);
#   - the data files (source patch bundle, project skeleton, resource overlay) are taken out of a Setup
#     jar with plain unzip (nothing in it runs) and accepted only if they match the pinned SHA-256s.
# Result: <kit dir> laid out like a Setup install (CLI jar + inputs/*.zip).
#
#   bash tools/real/kit-from-source.sh <Setup jar (data only)> <kit dir>
set -euo pipefail
setup=$1; kit=$2
RID_GIT="https://radicle.jarg.io/rad:z2BWVCwcwTyoQ2veMJLb1eFpMtJDj.git"
HEAD_PIN=24d9c4d0737477e74182ff73b4c2be0e47f5bf5e
declare -A PINS=(
  [source-patch-bundle.zip]=fd944e9cabbebbf4bddce8a39e1b233b3c7d0cd4f860f9cae37550a3fcfa8b02
  [project-skeleton-v5-teavm-runtime-verified.zip]=3656a83ed8187e2d859612c566f3aa73e242bf1e4633990c5bb4929e0a846c94
  [resource-overlay-normal.zip]=2ba7e3376891c64f8bf57f3687e05b8dbe1971a75475b6825449e5e5f96d71f3
)
mkdir -p "$kit/inputs"; kit=$(cd "$kit" && pwd)

echo "== data files from the Setup jar (unzip only, nothing executed)"
work=$(mktemp -d)
unzip -q -o "$setup" -d "$work/setup"
# Nested archives may hold the inputs; open zips (never jars' code) up to two levels.
for z in $(find "$work/setup" -type f -name '*.zip'); do unzip -q -o "$z" -d "$z.d" 2>/dev/null || true; done
for name in "${!PINS[@]}"; do
  found=""
  while IFS= read -r f; do
    if [ "$(sha256sum "$f" | cut -d' ' -f1)" = "${PINS[$name]}" ]; then found=$f; break; fi
  done < <(find "$work/setup" -type f -name '*.zip')
  if [ -z "$found" ]; then
    echo "FATAL: no zip in the Setup jar matches the pinned $name (${PINS[$name]:0:16}...)"
    find "$work/setup" -type f -name '*.zip' -printf '   %10s %P\n' | head -20
    exit 1
  fi
  cp "$found" "$kit/inputs/$name"; echo "  $name: MATCH (${found#$work/setup/})"
done

echo "== patcher from source at the pinned commit"
src="$work/src"
git clone -q "$RID_GIT" "$src"
git -C "$src" checkout -q --detach "$HEAD_PIN"
[ "$(git -C "$src" rev-parse HEAD)" = "$HEAD_PIN" ] || { echo "FATAL: source head mismatch"; exit 1; }
echo "source at $(git -C "$src" rev-parse HEAD)"
(cd "$src" && find . -maxdepth 3 -not -path './.git*' \( -name '*.sh' -o -name 'build.gradle*' -o -name 'settings.gradle*' -o -name 'pom.xml' -o -name '*.md' \) | sort | head -40)
cli_dir=$(dirname "$(find "$src" -path '*java-cli*' \( -name 'build.sh' -o -name 'build.gradle*' \) -print -quit 2>/dev/null)" 2>/dev/null || true)
[ -z "$cli_dir" ] && cli_dir=$(find "$src" -type d -name 'java-cli' -print -quit)
echo "cli source dir: ${cli_dir:-not found}"
[ -n "$cli_dir" ] || exit 1
cd "$cli_dir"
ls
if [ -f build.sh ]; then bash build.sh 2>&1 | tail -30
elif [ -f gradlew ]; then ./gradlew --no-daemon -q build 2>&1 | tail -30
elif ls build.gradle* >/dev/null 2>&1; then gradle --no-daemon -q build 2>&1 | tail -30
fi
cli=$(find "$cli_dir" -name '*java-cli*.jar' -newer "$src/.git/HEAD" -print -quit); [ -z "$cli" ] && cli=$(find "$cli_dir" -path '*build*' -name '*cli*.jar' -print -quit)
[ -n "$cli" ] || { echo "FATAL: CLI jar not produced"; find "$cli_dir" -name '*.jar' | head; exit 1; }
cp "$cli" "$kit/eaglercraft-26.2-java-cli.jar"
# Anything else the source build produced next to the CLI (tool jars, scripts) comes along.
cp -n "$(dirname "$cli")"/*.jar "$kit/" 2>/dev/null || true
echo "kit assembled at $kit:"; (cd "$kit" && find . -maxdepth 2 | sort)
