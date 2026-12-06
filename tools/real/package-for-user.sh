#!/usr/bin/env bash
# Packages the built client for the project owner to test locally, ENCRYPTED to the owner's handoff key
# (tools/real/handoff.pub.pem; the private key never enters the repo or CI). The built client is never
# published: only the encrypted blob leaves the runner.
#   bash tools/real/package-for-user.sh <web-built dir> <hooked dir> <out dir>
set -euo pipefail
web=$1 hooked=$2
mkdir -p "$3" && out=$(cd "$3" && pwd)
pkg=$(mktemp -d)/eaglercraft-live-mods
mkdir -p "$pkg" "$out"
cp -rL "$web"/. "$pkg"/
rm -f "$pkg/classes.names.json" "$pkg"/modlab-config.js "$pkg"/modlab-page.js
node tools/web-inject.mjs "$pkg" "$hooked" index.html
cat > "$pkg/serve.mjs" <<'JS'
// Serves this folder at http://localhost:8080 with the headers the game needs (cross-origin isolation).
// Run: node serve.mjs   (Node 18+), then open the address in Chrome.
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
const root = resolve(new URL(".", import.meta.url).pathname);
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".json": "application/json", ".png": "image/png", ".css": "text/css", ".epk": "application/octet-stream" };
const port = Number(process.env.PORT || 8080);
createServer((req, res) => {
  const p = resolve(root, "." + decodeURIComponent(new URL(req.url, "http://x").pathname));
  const file = p.startsWith(root) && existsSync(p) && statSync(p).isDirectory() ? join(p, "index.html") : p;
  if (!file.startsWith(root) || !existsSync(file)) return res.writeHead(404).end();
  res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream", "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp", "cross-origin-resource-policy": "cross-origin" });
  res.end(readFileSync(file));
}).listen(port, () => console.log(`Eaglercraft Live Mods: http://localhost:${port}/`));
JS
cat > "$pkg/README.txt" <<'TXT'
Eaglercraft 26.2 with Live Mods - local test build (not for publishing).

1. Install Node.js 18 or newer.
2. In this folder: node serve.mjs
3. Open http://localhost:8080/ in Chrome (or another Chromium browser).
4. Mods: open the Mods screen and drop Fabric .jar files in (they stay in your browser).

Opening index.html straight from disk will not work: the game needs the server's headers.
TXT
( cd "$(dirname "$pkg")" && tar -cf - eaglercraft-live-mods | xz -T0 -6 > "$out/build.tar.xz" )
key=$(openssl rand -hex 32)
openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass "pass:$key" -in "$out/build.tar.xz" -out "$out/build.tar.xz.enc"
printf '%s' "$key" | openssl pkeyutl -encrypt -pubin -inkey tools/real/handoff.pub.pem -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 -out "$out/build.key.enc"
rm -f "$out/build.tar.xz"
split -b 90m -d "$out/build.tar.xz.enc" "$out/build.tar.xz.enc.part"
rm -f "$out/build.tar.xz.enc"
ls -la "$out"
