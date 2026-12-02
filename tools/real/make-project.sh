#!/usr/bin/env bash
# Creates the patched 26.2 source project from the kit and the official client jar.
#   bash tools/real/make-project.sh <inputs dir> <kit dir> <project dir>
# The kit's CLI flags are discovered from its --help output (recorded in the log) and the common
# spellings are tried in turn; each wrong guess fails fast. Exit 0 only if a Gradle project exists.
set -uo pipefail
in=$1; kit=$2; proj=$3
setup="$in/Eaglercraft-26.2-u1-Setup.jar"; client=$(cd "$in" && pwd)/client-26.2.jar
mkdir -p "$kit"; kit=$(cd "$kit" && pwd); mkdir -p "$(dirname "$proj")"; proj=$(cd "$(dirname "$proj")" && pwd)/$(basename "$proj")
export JAVA_TOOL_OPTIONS="${JAVA_TOOL_OPTIONS:-} -Djava.awt.headless=true"

if [ -f "$setup" ] && echo "57bfcacdf24310d48f462a9a508fe2a59acad8487a8de34bb40963c46183c1bd  $setup" | sha256sum -c --status; then
  echo "== pinned Setup jar: official headless install"
  timeout 900 java -jar "$setup" --install-dir "$kit" 2>&1 | tail -15
else
  echo "== no pinned Setup jar: kit from source + verified data files"
  bash "$(dirname "$0")/kit-from-source.sh" "$in/Eaglercraft-26.2-u1-Setup.data-only.jar" "$kit" || exit 1
fi
echo "== installed kit"; (cd "$kit" && find . -maxdepth 2 | sort | head -60)
cli=$(find "$kit" -name 'eaglercraft-26.2-java-cli.jar' -print -quit); [ -z "$cli" ] && cli=$(find "$kit" -name '*cli*.jar' -print -quit)
echo "== CLI: ${cli:-none found}"
[ -z "$cli" ] && exit 1
cd "$(dirname "$cli")"
[ -f "$kit/kit.env" ] && . "$kit/kit.env"
echo "-- $(basename "$cli") --help"; timeout 120 java -jar "$cli" --help 2>&1 | head -60
echo "-- create-dev --help"; timeout 120 java -jar "$cli" create-dev --help > "$kit/create-dev-help.txt" 2>&1; head -80 "$kit/create-dev-help.txt"

# Build the create-dev command from the options the CLI itself lists (usage text from --help and the
# top-level help); unknown options are never passed.
mapfile -t ARGS < <(python3 - "$kit" "$client" "$proj" "${JAVA_HOME_17_X64:-$JAVA_HOME}" "${skeleton:-}" "${skeleton_sha256:-}" <<'PY'
import re, sys, pathlib
kit, client, proj, j17, skel, skel_sha = sys.argv[1:7]
k = pathlib.Path(kit)
helptext = (k / "create-dev-help.txt").read_text(errors="replace")
opts = set(re.findall(r"--[a-z0-9][a-z0-9-]*", helptext))
args = ["create-dev"]
def add(names, value):
    for n in names:
        if n in opts:
            args.extend([n, value]); return True
    return False
add(["--jar", "--client-jar", "--minecraft-jar", "--official-jar"], client)
add(["--output", "--out", "--project"], proj)
add(["--vineflower"], str(k / "inputs/vineflower-1.12.0.jar"))
add(["--java17", "--java-17"], j17)
if skel:
    add(["--project-skeleton", "--skeleton"], str(k / skel))
    add(["--expected-skeleton-sha256"], skel_sha)
ov = k / "inputs/resource-overlay-normal.zip"
for n in sorted(opts):
    if "overlay" in n and "sha" not in n: args.extend([n, str(ov)])
    if "overlay" in n and "sha" in n: args.extend([n, "2ba7e3376891c64f8bf57f3687e05b8dbe1971a75475b6825449e5e5f96d71f3"])
    if "bundle" in n and "sha" not in n and (k / "source-patch-bundle.zip").exists(): args.extend([n, str(k / "source-patch-bundle.zip")])
    if "bundle" in n and "sha" in n: args.extend([n, "fd944e9cabbebbf4bddce8a39e1b233b3c7d0cd4f860f9cae37550a3fcfa8b02"])
if len(opts) < 3:  # no usable help: the documented minimum (README of the source)
    args = ["create-dev", "--jar", client, "--output", proj, "--vineflower", str(k / "inputs/vineflower-1.12.0.jar"), "--java17", j17]
    if skel: args += ["--project-skeleton", str(k / skel), "--expected-skeleton-sha256", skel_sha]
print("\n".join(args))
PY
)
echo "== java -jar $(basename "$cli") ${ARGS[*]}"
rm -rf "$proj"
timeout 5400 java -Xmx4g -jar "$cli" "${ARGS[@]}" 2>&1 | tail -60
if [ -f "$proj/settings.gradle.kts" ] || [ -f "$proj/settings.gradle" ]; then echo "project created at $proj"; ls "$proj"; exit 0; fi
echo "create-dev did not produce a Gradle project"
exit 1
