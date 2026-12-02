/**
 * Census step 1: download the most-downloaded client-side Fabric mods for a Minecraft version from
 * Modrinth's public API, verify each file's SHA-512, and write manifest.json. Jars are kept only
 * on the CI machine; they are never committed.
 *
 *   npx tsx tools/census/fetch.ts [--version 26.2] [--limit 200] [--out census-jars]
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
};
const version = arg("version", "26.2");
const limit = Number(arg("limit", "200"));
const out = arg("out", "census-jars");
const API = "https://api.modrinth.com/v2";
const UA = "4kittykittykittycat-gif/Eaglercraft-Live-Mods census (github.com/4kittykittykittycat-gif/Eaglercraft-Live-Mods)";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function get(url: string): Promise<Response> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url, { headers: { "User-Agent": UA } });
    if (res.status === 429) {
      await sleep(Number(res.headers.get("x-ratelimit-reset") ?? "10") * 1000);
      continue;
    }
    await sleep(220); // stay well under 300 requests/minute
    return res;
  }
  throw new Error(`rate limited: ${url}`);
}

interface Hit {
  project_id: string;
  slug: string;
  title: string;
  downloads: number;
  client_side?: string;
  server_side?: string;
  license?: string;
}

interface ManifestEntry {
  slug: string;
  title: string;
  projectId: string;
  downloads: number;
  clientSide: string;
  serverSide: string;
  license: string;
  versionNumber?: string;
  file?: string;
  size?: number;
  sha512ok?: boolean;
  skipped?: string;
}

mkdirSync(out, { recursive: true });
const facets = JSON.stringify([["categories:fabric"], [`versions:${version}`], ["project_type:mod"]]);
const hits: Hit[] = [];
for (let offset = 0; hits.length < limit * 2 && offset < 1000; offset += 100) {
  const res = await get(`${API}/search?facets=${encodeURIComponent(facets)}&index=downloads&limit=100&offset=${offset}`);
  if (!res.ok) throw new Error(`search failed: ${res.status} ${await res.text()}`);
  const page = (await res.json()) as { hits: Hit[]; total_hits: number };
  hits.push(...page.hits);
  if (page.hits.length < 100) break;
}

const manifest: ManifestEntry[] = [];
let downloaded = 0;
for (const h of hits) {
  if (downloaded >= limit) break;
  const entry: ManifestEntry = {
    slug: h.slug,
    title: h.title,
    projectId: h.project_id,
    downloads: h.downloads,
    clientSide: h.client_side ?? "unknown",
    serverSide: h.server_side ?? "unknown",
    license: h.license ?? "unknown",
  };
  manifest.push(entry);
  if (entry.clientSide === "unsupported") {
    entry.skipped = "server-only";
    continue;
  }
  const vres = await get(`${API}/project/${h.project_id}/version?loaders=${encodeURIComponent('["fabric"]')}&game_versions=${encodeURIComponent(JSON.stringify([version]))}&include_changelog=false`);
  if (!vres.ok) {
    entry.skipped = `versions ${vres.status}`;
    continue;
  }
  const versions = (await vres.json()) as { version_number: string; files: { url: string; filename: string; primary: boolean; size: number; hashes: { sha512?: string } }[] }[];
  const v = versions[0];
  const f = v?.files.find((x) => x.primary && x.filename.endsWith(".jar")) ?? v?.files.find((x) => x.filename.endsWith(".jar"));
  if (!v || !f) {
    entry.skipped = "no fabric jar for this version";
    continue;
  }
  if (f.size > 64 * 1024 * 1024) {
    entry.skipped = `too large (${f.size} bytes)`;
    continue;
  }
  const fres = await get(f.url);
  if (!fres.ok) {
    entry.skipped = `download ${fres.status}`;
    continue;
  }
  const bytes = new Uint8Array(await fres.arrayBuffer());
  const sha = createHash("sha512").update(bytes).digest("hex");
  entry.versionNumber = v.version_number;
  entry.file = `${String(downloaded).padStart(3, "0")}-${h.slug}.jar`;
  entry.size = bytes.length;
  entry.sha512ok = !f.hashes.sha512 || f.hashes.sha512 === sha;
  if (!entry.sha512ok) {
    entry.skipped = "sha512 mismatch";
    continue;
  }
  writeFileSync(join(out, entry.file), bytes);
  downloaded++;
  console.log(`${String(downloaded).padStart(3)} ${h.slug} ${v.version_number} (${bytes.length} bytes)`);
}
writeFileSync(join(out, "manifest.json"), JSON.stringify({ version, fetchedAt: new Date().toISOString(), searched: hits.length, downloaded, mods: manifest }, null, 2));
console.log(`downloaded ${downloaded} jars (${hits.length} search hits)`);
