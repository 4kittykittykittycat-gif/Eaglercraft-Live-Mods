#!/usr/bin/env bash
# Real mods for the build: download (SHA-512 from Modrinth), list what they touch, merge into the
# hook list.   bash tools/real/real-mods.sh <out dir> <base decl> <merged decl out>
set -uo pipefail
out=$1; base=$2; merged=$3
mkdir -p "$out"
for slug in $(grep -vE '^\s*(#|$)' tools/real/mods.txt); do
  v=$(curl -fsSL "https://api.modrinth.com/v2/project/$slug/version?loaders=%5B%22fabric%22%5D&game_versions=%5B%2226.2%22%5D" | python3 -c '
import json,sys
vs=json.load(sys.stdin)
if not vs: sys.exit(0)
f=next((f for f in vs[0]["files"] if f.get("primary")), vs[0]["files"][0])
print(vs[0]["version_number"], f["url"], f["hashes"]["sha512"])' 2>/dev/null)
  [ -z "$v" ] && { echo "$slug: no fabric 26.2 version"; continue; }
  read -r ver url sha <<<"$v"
  if curl -fsSL -o "$out/$slug.jar" "$url" && echo "$sha  $out/$slug.jar" | sha512sum -c --status; then echo "$slug $ver: sha512 OK"; else echo "$slug: download/hash failed"; rm -f "$out/$slug.jar"; fi
done
npx tsx tools/mod-refs.ts "$out" --json "$out/mod-refs.json" | grep -E "^===|^game:"
npx tsx tools/real/decl-from-refs.ts "$base" "$out/mod-refs.json" "$merged"
