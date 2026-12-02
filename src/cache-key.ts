/** Cache key per specs/cache-key.md. Any component change = cache miss. */
export const CACHE_SCHEMA = 1;

export interface CacheKeyParts {
  jarSha256: string; // lowercase hex, 64 chars
  baseBuildId: string;
  engineVersion: string;
}

export function cacheKey(p: CacheKeyParts): string {
  if (!/^[0-9a-f]{64}$/.test(p.jarSha256)) throw new Error("jarSha256 must be 64 lowercase hex chars");
  for (const [k, v] of [["baseBuildId", p.baseBuildId], ["engineVersion", p.engineVersion]] as const) {
    if (!v || v.includes("|")) throw new Error(`${k} must be non-empty and contain no "|"`);
  }
  return `v${CACHE_SCHEMA}|${p.jarSha256}|${p.baseBuildId}|${p.engineVersion}`;
}
