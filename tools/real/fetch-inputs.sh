#!/usr/bin/env bash
# Downloads the two inputs of a real 26.2 build into $1 (default work/inputs) and verifies them.
# These files are NEVER committed (Minecraft code; third-party kit). CI only.
#
#   1. Official Minecraft 26.2 client jar, from Mojang's public version manifest, SHA-1 checked
#      against the manifest.
#   2. The Eaglercraft 26.2 u1 Setup jar (o_xer's patcher kit: patcher, source-patch bundle, project
#      skeleton, resource overlay). Pinned by size and SHA-256. Hash and download location as recorded
#      by an independent builder (github.com/lauraevan/testbuild, Pins.java) for the Radicle release
#      rad:z2BWVCwcwTyoQ2veMJLb1eFpMtJDj / 36fcf6e983b7326e9f1cb47c1796f8f5d385e99f. UNVERIFIED that
#      this release is o_xer's own; any copy is accepted only if its bytes match the pinned hash.
set -euo pipefail
out=${1:-work/inputs}
mkdir -p "$out"
client_only=${2:-}

SETUP="$out/Eaglercraft-26.2-u1-Setup.jar"
SETUP_SHA256=57bfcacdf24310d48f462a9a508fe2a59acad8487a8de34bb40963c46183c1bd
SETUP_SIZE=77804659
SETUP_URLS=(
  "https://eaglercraft-26-2-u1-cdn.u2471966200.workers.dev/Eaglercraft-26.2-u1-Setup.jar"
)
# The kit's receipt expects exactly this official jar (SHA-256), per the same builder's pins.
CLIENT_SHA256=40896ee9f1e2bec3c934daac7e93d41e9e3d9c2f8ae0ca366d52ffbfd1afa290

verify_setup() {
  [ -f "$1" ] || return 1
  [ "$(stat -c %s "$1")" = "$SETUP_SIZE" ] || { echo "size mismatch: $(stat -c %s "$1")"; return 1; }
  echo "$SETUP_SHA256  $1" | sha256sum -c --status
}

if [ "$client_only" = "--client-only" ]; then echo "setup: skipped (--client-only)"
elif ! verify_setup "$SETUP" 2>/dev/null; then
  ok=0
  for url in "${SETUP_URLS[@]}"; do
    echo "setup: trying $url"
    if curl -fsSL --retry 3 -o "$SETUP.part" "$url" && verify_setup "$SETUP.part"; then
      mv "$SETUP.part" "$SETUP"; ok=1; echo "setup: OK (sha256 matches)"; break
    fi
    echo "setup: rejected ($url)"
  done
  if [ "$ok" != 1 ]; then
    # No pinned copy exists any more. Keep the CDN's current upload as DATA ONLY: nothing in it is
    # executed. tools/real/kit-from-source.sh takes the patch bundle / skeleton / overlay out of it with
    # unzip and accepts them only if they match their own pinned SHA-256s; the patcher itself is built
    # from source at the pinned commit.
    DATA="$out/Eaglercraft-26.2-u1-Setup.data-only.jar"
    curl -fsSL --retry 3 -o "$DATA" "${SETUP_URLS[0]}" && unzip -tq "$DATA" >/dev/null 2>&1 \
      || { rm -f "$DATA"; echo "FATAL: no usable copy of the Setup jar"; exit 1; }
    echo "setup: no pinned copy; saved the CDN upload as data only: $(stat -c %s "$DATA") bytes, sha256 $(sha256sum "$DATA" | cut -d' ' -f1)"
  fi
  rm -f "$SETUP.part"
fi

CLIENT="$out/client-26.2.jar"
manifest=$(curl -fsSL --retry 3 https://piston-meta.mojang.com/mc/game/version_manifest_v2.json)
vurl=$(python3 -c 'import json,sys; m=json.load(sys.stdin); print(next(v["url"] for v in m["versions"] if v["id"]=="26.2"))' <<<"$manifest")
curl -fsSL --retry 3 -o "$out/26.2.json" "$vurl"
read -r curl_url sha1 < <(python3 -c 'import json,sys; d=json.load(open(sys.argv[1]))["downloads"]["client"]; print(d["url"], d["sha1"])' "$out/26.2.json")
if ! { [ -f "$CLIENT" ] && echo "$sha1  $CLIENT" | sha1sum -c --status; }; then
  curl -fsSL --retry 3 -o "$CLIENT" "$curl_url"
  echo "$sha1  $CLIENT" | sha1sum -c --status || { echo "FATAL: client jar SHA-1 mismatch"; exit 1; }
fi
echo "client: OK ($(stat -c %s "$CLIENT") bytes, sha1 $sha1)"
if echo "$CLIENT_SHA256  $CLIENT" | sha256sum -c --status; then echo "client: SHA-256 matches the kit's expected jar"; else echo "WARNING: client SHA-256 $(sha256sum "$CLIENT" | cut -c1-16)... differs from the kit's expected jar"; fi
