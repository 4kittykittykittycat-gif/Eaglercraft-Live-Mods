#!/usr/bin/env bash
# Real mods for the build: download (SHA-512 from Modrinth), list what they touch, merge into the
# hook list.   bash tools/real/real-mods.sh <out dir> <base decl> <merged decl out>
set -uo pipefail
out=$1; base=$2; merged=$3
mkdir -p "$out"
# Each mod plus its required dependencies (SHA-512 checked; Fabric API is provided live).
python3 -I tools/real/modrinth-fetch.py "$out" $(grep -vE '^\s*(#|$)' tools/real/mods.txt)
npx tsx tools/mod-refs.ts "$out" --json "$out/mod-refs.json" | grep -E "^===|^game:"
npx tsx tools/real/decl-from-refs.ts "$base" "$out/mod-refs.json" "$merged"
