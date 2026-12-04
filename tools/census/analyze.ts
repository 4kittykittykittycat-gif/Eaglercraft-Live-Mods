/**
 * Census step 2: scan every downloaded jar and answer the C2 questions with data:
 *  - verdict distribution, which rules block how many mods (and how many downloads)
 *  - which mixin kinds and targets real mods use
 *  - the hook set-cover curve: open N hooks -> M mods (and X% of downloads) become live-capable
 *
 *   npx tsx tools/census/analyze.ts <census-jars dir> <out dir>
 *
 * Writes summary.json, mods.csv, census.csv, setcover.json, hooks.candidate.json, README.md.
 */
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { scanBytes, CAPS_STAGE1, CAPS_LIVE, type EngineCaps, type VerdictReport } from "../../src/scan.ts";

const [jarDir = "census-jars", out = "census-out"] = process.argv.slice(2);
mkdirSync(out, { recursive: true });

interface ManifestMod {
  slug: string;
  title: string;
  downloads: number;
  file?: string;
  license: string;
  clientSide: string;
  skipped?: string;
}
const manifest = JSON.parse(readFileSync(join(jarDir, "manifest.json"), "utf8")) as { version: string; mods: ManifestMod[]; searched: number; downloaded: number };
const files = new Set(readdirSync(jarDir).filter((f) => f.endsWith(".jar")));
const mods = manifest.mods.filter((m) => m.file && files.has(m.file));

/** Engine roadmap levels, cumulative. Each one re-scans every jar to measure what it unlocks. */
const CAPS_PLUGINS: EngineCaps = { ...CAPS_LIVE, engineVersion: "census-plugins", mixinPlugins: true };
/** A future engine that implements every mixin kind via call-site hooks (C2 end state). */
const CAPS_ALL_KINDS: EngineCaps = {
  ...CAPS_PLUGINS,
  engineVersion: "census-all-kinds",
  injectors: new Set([...CAPS_STAGE1.injectors, "redirect", "modifyArg", "modifyArgs", "modifyVariable", "modifyConstant", "overwrite", "modifyExpressionValue", "modifyReceiver", "wrapWithCondition", "wrapOperation", "wrapMethod", "mixinExtrasOther"]),
  injectPoints: new Set(["HEAD", "CTOR_HEAD", "RETURN", "TAIL", "INVOKE", "INVOKE_ASSIGN", "FIELD", "NEW", "CONSTANT", "LOAD", "STORE", "JUMP", "INVOKE_STRING"]),
  kindPoints: undefined,
};

// Pass 1: learn which mod ids the census itself provides (so inter-mod dependencies count as satisfiable).
const base = new Map([["fabricloader", "0.19.3"], ["java", "25"], ["fabric-api", "999.0.0"]]);
const pass1 = new Map<string, VerdictReport>();
for (const m of mods) {
  const bytes = new Uint8Array(readFileSync(join(jarDir, m.file!)));
  pass1.set(m.file!, await scanBytes(bytes, m.file!, { minecraftVersion: manifest.version, providedMods: base, caps: CAPS_STAGE1 }));
}
const provided = new Map(base);
for (const r of pass1.values()) if (r.mod) provided.set(r.mod.id, r.mod.version);

// Pass 2: stage-1 engine and all-kinds engine, with dependencies available.
interface Row {
  m: ManifestMod;
  stage1: VerdictReport;
  live: VerdictReport;
  plugins: VerdictReport;
  all: VerdictReport;
  needsFabricApi: boolean;
}
const rows: Row[] = [];
for (const m of mods) {
  const bytes = new Uint8Array(readFileSync(join(jarDir, m.file!)));
  const stage1 = await scanBytes(bytes, m.file!, { minecraftVersion: manifest.version, providedMods: provided, caps: CAPS_STAGE1 });
  const live = await scanBytes(bytes, m.file!, { minecraftVersion: manifest.version, providedMods: provided, caps: CAPS_LIVE });
  const plugins = await scanBytes(bytes, m.file!, { minecraftVersion: manifest.version, providedMods: provided, caps: CAPS_PLUGINS });
  const all = await scanBytes(bytes, m.file!, { minecraftVersion: manifest.version, providedMods: provided, caps: CAPS_ALL_KINDS });
  rows.push({ m, stage1, live, plugins, all, needsFabricApi: false });
}
// Fabric API dependency: scan once more without it, only to count.
for (const row of rows) {
  const bytes = new Uint8Array(readFileSync(join(jarDir, row.m.file!)));
  const withoutApi = new Map(provided);
  withoutApi.delete("fabric-api");
  const r = await scanBytes(bytes, row.m.file!, { minecraftVersion: manifest.version, providedMods: withoutApi, caps: CAPS_STAGE1 });
  row.needsFabricApi = r.findings.some((f) => f.rule === "MISSING_DEPENDENCY" && f.message.includes('"fabric-api"'));
}

const totalDownloads = rows.reduce((s, r) => s + r.m.downloads, 0) || 1;
const pct = (x: number, of: number) => Math.round((x / (of || 1)) * 1000) / 10;
const countBy = <T>(xs: T[], key: (x: T) => string) => xs.reduce<Record<string, number>>((acc, x) => ((acc[key(x)] = (acc[key(x)] ?? 0) + 1), acc), {});

// Rules: how many mods each rule affects, by severity.
const ruleMods = new Map<string, { sev: string; mods: Set<string>; downloads: number }>();
for (const r of rows) {
  const seen = new Set<string>();
  for (const f of r.stage1.findings) {
    if (seen.has(f.rule)) continue;
    seen.add(f.rule);
    const e = ruleMods.get(f.rule) ?? { sev: f.severity, mods: new Set(), downloads: 0 };
    e.mods.add(r.m.slug);
    e.downloads += r.m.downloads;
    ruleMods.set(f.rule, e);
  }
}

// Mixin usage.
const kindMods = new Map<string, Set<string>>();
const kindCount: Record<string, number> = {};
const targetMods = new Map<string, Set<string>>();
for (const r of rows) {
  for (const c of r.stage1.census) {
    kindCount[c.kind] = (kindCount[c.kind] ?? 0) + 1;
    (kindMods.get(c.kind) ?? kindMods.set(c.kind, new Set()).get(c.kind)!).add(r.m.slug);
    const t = `${c.targetClass}.${methodName(c.targetMethod)}`;
    (targetMods.get(t) ?? targetMods.set(t, new Set()).get(t)!).add(r.m.slug);
  }
}
function methodName(sel: string): string {
  const s = sel.replace(/^L[^;]+;/, "");
  const p = s.search(/[(:]/);
  return p >= 0 ? s.slice(0, p) : s;
}

// ---------------------------------------------------------------------------------------------
// Set cover. A mod is coverable if every blocking finding is about hooks/kinds (fixable by opening
// hooks and implementing kinds). Keys: "<class> <method name> @<position>" (name-only: overloads merge).

const HOOKABLE = new Set(["MIXIN_KIND", "INJECT_POINT", "NO_HOOK", "MIXIN_TARGET_MISSING", "MIXIN_METHOD_MISSING"]);
const blocking = (r: VerdictReport) => r.findings.filter((f) => f.severity === "catalog" || f.severity === "unsupported");

function hookKeys(r: VerdictReport, kinds: (k: string) => boolean): Set<string> {
  const keys = new Set<string>();
  for (const c of r.census) {
    if (c.kind === "accessor" || c.kind === "invoker" || !kinds(c.kind)) continue;
    const pos = c.kind === "overwrite" ? "METHOD" : c.position.replace(/ #\d+$/, "");
    keys.add(`${c.targetClass} ${methodName(c.targetMethod)} @${pos}`);
  }
  return keys;
}

function cover(candidates: { slug: string; downloads: number; keys: Set<string> }[]) {
  const opened: string[] = [];
  const openSet = new Set<string>();
  const remaining = [...candidates];
  const curve: { hooks: number; mods: number; downloadsPct: number; added: string[] }[] = [{ hooks: 0, mods: 0, downloadsPct: 0, added: [] }];
  let mods = 0;
  let dl = 0;
  const take = () => {
    const done = remaining.filter((c) => [...c.keys].every((k) => openSet.has(k)));
    for (const d of done) remaining.splice(remaining.indexOf(d), 1);
    return done;
  };
  for (const d of take()) (mods++, (dl += d.downloads), curve[0].added.push(d.slug));
  curve[0].mods = mods;
  curve[0].downloadsPct = pct(dl, totalDownloads);
  while (remaining.length) {
    remaining.sort((a, b) => missing(a) - missing(b) || b.downloads - a.downloads);
    for (const k of remaining[0].keys) {
      if (!openSet.has(k)) {
        openSet.add(k);
        opened.push(k);
      }
    }
    const done = take();
    mods += done.length;
    dl += done.reduce((s, d) => s + d.downloads, 0);
    curve.push({ hooks: opened.length, mods, downloadsPct: pct(dl, totalDownloads), added: done.map((d) => d.slug) });
  }
  function missing(c: { keys: Set<string> }) {
    let n = 0;
    for (const k of c.keys) if (!openSet.has(k)) n++;
    return n;
  }
  return { opened, curve };
}

const stage1Kinds = (k: string) => k === "inject" || k === "modifyReturnValue";
const isCandidate = (r: VerdictReport, kindsImplemented: boolean) =>
  blocking(r).every((f) => HOOKABLE.has(f.rule) && (kindsImplemented || (f.rule !== "MIXIN_KIND" && f.rule !== "INJECT_POINT")));
const candidatesFor = (pick: (r: Row) => VerdictReport, allKinds: boolean) =>
  rows.filter((r) => isCandidate(pick(r), allKinds)).map((r) => ({ slug: r.m.slug, downloads: r.m.downloads, keys: hookKeys(pick(r), allKinds ? () => true : stage1Kinds) }));
const stage1Candidates = candidatesFor((r) => r.stage1, false);
const liveCandidates = rows
  .filter((r) => isCandidate(r.live, false))
  .map((r) => ({ slug: r.m.slug, downloads: r.m.downloads, keys: hookKeys(r.live, () => true) }));
const pluginCandidates = rows
  .filter((r) => isCandidate(r.plugins, false))
  .map((r) => ({ slug: r.m.slug, downloads: r.m.downloads, keys: hookKeys(r.plugins, () => true) }));
const allCandidates = candidatesFor((r) => r.all, true);
const stage1Cover = cover(stage1Candidates);
const liveCover = cover(liveCandidates);
const pluginCover = cover(pluginCandidates);
const allCover = cover(allCandidates);

// What still blocks mods once every mixin kind and plugin is supported: sole blockers first.
const remainingBlockers = new Map<string, { mods: number; sole: number; downloads: number }>();
for (const r of rows) {
  const rules = [...new Set(blocking(r.all).filter((f) => !HOOKABLE.has(f.rule)).map((f) => f.rule))];
  for (const rule of rules) {
    const e = remainingBlockers.get(rule) ?? { mods: 0, sole: 0, downloads: 0 };
    e.mods++;
    e.downloads += r.m.downloads;
    if (rules.length === 1) e.sole++;
    remainingBlockers.set(rule, e);
  }
}
// What keeps mods from the v0.4 level that the all-kinds level would take (the next mixin features
// to build): each blocking finding's message with its numbers and names made generic, sole blockers too.
const liveGap = new Map<string, { mods: Set<string>; sole: number; downloads: number; example: string }>();
const generic = (msg: string) => msg.replace(/\b(mixin config|config plugin) \S+/g, "$1 …").replace(/\([^)]*\)/g, "(…)").replace(/\d+/g, "N").slice(0, 120);
for (const r of rows) {
  if (isCandidate(r.live, false) || !isCandidate(r.all, true)) continue;
  const keys = [...new Set(blocking(r.live).map((f) => `${f.rule}: ${generic(f.message)}`))];
  for (const k of keys) {
    const e = liveGap.get(k) ?? { mods: new Set<string>(), sole: 0, downloads: 0, example: r.m.slug };
    if (!e.mods.has(r.m.slug)) {
      e.mods.add(r.m.slug);
      e.downloads += r.m.downloads;
      if (keys.length === 1) e.sole++;
    }
    liveGap.set(k, e);
  }
}
// Fabric API / Loader members the live runtime lacks, by how many mods need them (FABRIC_API_MEMBER).
const fabricMissing = new Map<string, { mods: Set<string>; sole: number; downloads: number }>();
for (const r of rows) {
  const rules = new Set(blocking(r.all).filter((f) => !HOOKABLE.has(f.rule)).map((f) => f.rule));
  for (const f of r.all.findings.filter((x) => x.rule === "FABRIC_API_MEMBER")) {
    const member = /\(([^)]+)\)$/.exec(f.message)?.[1] ?? f.message;
    const owner = member.slice(0, member.lastIndexOf("."));
    const e = fabricMissing.get(owner) ?? { mods: new Set<string>(), sole: 0, downloads: 0 };
    if (!e.mods.has(r.m.slug)) {
      e.mods.add(r.m.slug);
      e.downloads += r.m.downloads;
      if (rules.size === 1) e.sole++;
    }
    fabricMissing.set(owner, e);
  }
}
const sumDl = (c: { downloads: number }[]) => c.reduce((s, x) => s + x.downloads, 0);
const levels = [
  { level: "v0.2: @Inject HEAD/RETURN/TAIL, @ModifyReturnValue, accessors, invokers, duck interfaces, records", candidates: stage1Candidates, cover: stage1Cover },
  { level: "v0.4 beta (now): + call sites, @ModifyConstant, @WrapMethod, @Overwrite, mixin config plugins, @At FIELD/NEW/INVOKE_ASSIGN, @ModifyVariable STORE/LOAD, @Local and locals capture, Kotlin, client commands, extendable wideners", candidates: liveCandidates, cover: liveCover },
  { level: "+ (check) mixin config plugins", candidates: pluginCandidates, cover: pluginCover },
  { level: "+ every remaining mixin feature (@Slice, @Share, JUMP, ...)", candidates: allCandidates, cover: allCover },
].map((l) => ({ level: l.level, mods: l.candidates.length, downloadsPct: pct(sumDl(l.candidates), totalDownloads), hooksForAll: l.cover.opened.length }));

const at = (c: ReturnType<typeof cover>, hooks: number) => {
  let best = c.curve[0];
  for (const p of c.curve) if (p.hooks <= hooks) best = p;
  return { hooks, mods: best.mods, downloadsPct: best.downloadsPct };
};
const milestones = [0, 10, 25, 50, 100, 200, 400, 800];

// ---------------------------------------------------------------------------------------------
// Outputs

const verdicts1 = countBy(rows, (r) => r.stage1.verdict);
const verdictsAll = countBy(rows, (r) => r.all.verdict);
const summary = {
  minecraftVersion: manifest.version,
  searched: manifest.searched,
  scanned: rows.length,
  skipped: countBy(manifest.mods.filter((m) => m.skipped), (m) => m.skipped!.replace(/\d+/g, "N")),
  totalDownloads,
  assumptions: ["Fabric API and every mod id found in this census are treated as available", "no base index or hook table: target existence and hook availability are what the set cover estimates"],
  needsFabricApi: rows.filter((r) => r.needsFabricApi).length,
  withMixins: rows.filter((r) => r.stage1.mixins.classes > 0).length,
  verdictsStage1: verdicts1,
  verdictsAllKinds: verdictsAll,
  rules: Object.fromEntries(
    [...ruleMods.entries()].sort((a, b) => b[1].mods.size - a[1].mods.size).map(([k, v]) => [k, { severity: v.sev, mods: v.mods.size, downloadsPct: pct(v.downloads, totalDownloads) }]),
  ),
  injectorKinds: Object.fromEntries([...kindMods.entries()].sort((a, b) => b[1].size - a[1].size).map(([k, v]) => [k, { mods: v.size, injectors: kindCount[k] }])),
  topTargets: [...targetMods.entries()].sort((a, b) => b[1].size - a[1].size).slice(0, 40).map(([t, s]) => ({ target: t, mods: s.size })),
  roadmap: levels,
  remainingBlockers: Object.fromEntries([...remainingBlockers.entries()].sort((a, b) => b[1].mods - a[1].mods).map(([k, v]) => [k, { ...v, downloadsPct: pct(v.downloads, totalDownloads) }])),
  setCover: {
    live: { candidates: liveCandidates.length, hooksForAll: liveCover.opened.length, milestones: milestones.map((h) => at(liveCover, h)) },
    plugins: { candidates: pluginCandidates.length, hooksForAll: pluginCover.opened.length, milestones: milestones.map((h) => at(pluginCover, h)) },
    stage1: { candidates: stage1Candidates.length, hooksForAll: stage1Cover.opened.length, milestones: milestones.map((h) => at(stage1Cover, h)) },
    allKinds: { candidates: allCandidates.length, hooksForAll: allCover.opened.length, milestones: milestones.map((h) => at(allCover, h)) },
  },
  scanTimeMs: { total: rows.reduce((s, r) => s + r.stage1.timingMs, 0), max: Math.max(0, ...rows.map((r) => r.stage1.timingMs)) },
};
writeFileSync(join(out, "summary.json"), JSON.stringify(summary, null, 2));
writeFileSync(join(out, "setcover.json"), JSON.stringify({ stage1: stage1Cover, live: liveCover, plugins: pluginCover, allKinds: allCover }, null, 2));
writeFileSync(
  join(out, "hooks.candidate.json"),
  JSON.stringify(
    {
      note: "Greedy order from the census. Method names only: resolve descriptors against the real base build before generating hook sites.",
      stage1: stage1Cover.opened.map((k, i) => ({ order: i, key: k })),
      live: liveCover.opened.map((k, i) => ({ order: i, key: k })),
      allKinds: allCover.opened.map((k, i) => ({ order: i, key: k })),
    },
    null,
    2,
  ),
);

const csv = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
writeFileSync(
  join(out, "mods.csv"),
  [
    "slug,modId,downloads,license,verdictStage1,verdictAllKinds,needsFabricApi,mixinClasses,injectors,topReason,ms",
    ...rows.map((r) =>
      [r.m.slug, r.stage1.mod?.id, r.m.downloads, r.m.license, r.stage1.verdict, r.all.verdict, r.needsFabricApi, r.stage1.mixins.classes, r.stage1.census.length, r.stage1.summary, r.stage1.timingMs].map(csv).join(","),
    ),
  ].join("\n") + "\n",
);
writeFileSync(
  join(out, "census.csv"),
  [
    "slug,modId,mixinClass,targetClass,targetMethod,kind,position,cancellable",
    ...rows.flatMap((r) => r.stage1.census.map((c) => [r.m.slug, c.modId, c.mixinClass, c.targetClass, c.targetMethod, c.kind, c.position, c.cancellable].map(csv).join(","))),
  ].join("\n") + "\n",
);

const md: string[] = [];
md.push(`# Census: top client-side Fabric mods for Minecraft ${manifest.version}`, "");
md.push(`Scanned **${rows.length}** jars (${manifest.searched} search hits; skipped: ${JSON.stringify(summary.skipped)}). ${summary.withMixins} use mixins; ${summary.needsFabricApi} require Fabric API.`, "");
md.push("Assumptions: Fabric API and every mod in this census count as available; no base build yet, so hook availability is what the set cover estimates.", "");
const verdictsLive = countBy(rows, (r) => r.live.verdict);
md.push("## Verdicts (no hook table: assumes every needed hook exists)", "", "| Verdict | v0.2 | v0.4 beta (now) | All mixin kinds |", "|---|---|---|---|");
for (const v of ["WORKS", "WORKS_WITH_LIMITS", "NEEDS_CATALOG_BUILD", "NOT_SUPPORTED"]) md.push(`| ${v} | ${verdicts1[v] ?? 0} | ${verdictsLive[v] ?? 0} | ${verdictsAll[v] ?? 0} |`);
md.push("", "## Roadmap: mods that become live-capable at each engine level", "", "(Assuming enough hooks are compiled in; the next table shows how many.)", "", "| Engine level | Mods | % downloads | Hooks for all of them |", "|---|---|---|---|");
for (const l of levels) md.push(`| ${l.level} | ${l.mods} | ${l.downloadsPct}% | ${l.hooksForAll} |`);
md.push("", "## What keeps mods from v0.4 that every mixin feature would unblock", "", "| Blocking finding (generic) | Mods | Only blocker | % downloads | e.g. |", "|---|---|---|---|---|");
for (const [k, v] of [...liveGap.entries()].sort((a, b) => b[1].mods.size - a[1].mods.size).slice(0, 30)) md.push(`| ${k.replace(/\|/g, "\\|")} | ${v.mods.size} | ${v.sole} | ${pct(v.downloads, totalDownloads)}% | ${v.example} |`);
// MixinExtras expressions (src/mixinexpr.ts): why the ones not lowered weren't (reason only, not the mod's text).
const exprWhy = new Map<string, { mods: Set<string>; points: number }>();
for (const r of rows) {
  for (const f of r.live.findings) {
    const m = /expression (?:(not lowered: [^(]+?) \(|(lowered to [A-Z]+) )/.exec(f.message);
    if (!m) continue;
    const key = `${f.message.split(" ")[0]} ${m[1] ?? `${m[2]} (unique-only)`}`;
    const e = exprWhy.get(key) ?? { mods: new Set<string>(), points: 0 };
    e.mods.add(r.m.slug);
    e.points++;
    exprWhy.set(key, e);
  }
}
md.push("", "## MixinExtras expressions (lowered subset)", "", "| Handler / outcome | Points | Mods |", "|---|---|---|");
for (const [k, v] of [...exprWhy.entries()].sort((a, b) => b[1].points - a[1].points).slice(0, 30)) md.push(`| ${k.replace(/\|/g, "\\|")} | ${v.points} | ${[...v.mods].slice(0, 4).join(", ")} |`);
md.push("", "## What still blocks mods at the last level", "", "| Rule | Mods blocked | Only blocker | % downloads |", "|---|---|---|---|");
for (const [k, v] of Object.entries(summary.remainingBlockers)) md.push(`| ${k} | ${v.mods} | ${v.sole} | ${v.downloadsPct}% |`);
md.push("", "## Fabric API / Loader parts the live runtime lacks (by class; first finding per mod)", "", "| Class | Mods | Mods where Fabric API is the only blocker | % downloads |", "|---|---|---|---|");
for (const [k, v] of [...fabricMissing.entries()].sort((a, b) => b[1].mods.size - a[1].mods.size).slice(0, 40)) md.push(`| \`${k}\` | ${v.mods.size} | ${v.sole} | ${pct(v.downloads, totalDownloads)}% |`);
md.push("", "## Set cover: hooks needed vs. mods unblocked", "", "| Hooks opened | v0.4 mods | % downloads | All-kinds mods | % downloads |", "|---|---|---|---|---|");
for (const h of milestones) {
  const a = at(liveCover, h), b = at(allCover, h);
  md.push(`| ${h} | ${a.mods} | ${a.downloadsPct}% | ${b.mods} | ${b.downloadsPct}% |`);
}
md.push("", `v0.4 candidates: ${liveCandidates.length} (need ${liveCover.opened.length} hooks for all). All-kinds candidates: ${allCandidates.length} (need ${allCover.opened.length} hooks for all).`);
md.push("", "## Rules hit (stage-1 engine)", "", "| Rule | Severity | Mods | % downloads |", "|---|---|---|---|");
for (const [k, v] of Object.entries(summary.rules)) md.push(`| ${k} | ${v.severity} | ${v.mods} | ${v.downloadsPct}% |`);
md.push("", "## Mixin kinds", "", "| Kind | Mods | Injectors |", "|---|---|---|");
for (const [k, v] of Object.entries(summary.injectorKinds)) md.push(`| ${k} | ${v.mods} | ${v.injectors} |`);
md.push("", "## Most-targeted methods", "", "| Target | Mods |", "|---|---|");
for (const t of summary.topTargets.slice(0, 25)) md.push(`| \`${t.target}\` | ${t.mods} |`);
md.push("", `Scan time: ${summary.scanTimeMs.total} ms total, ${summary.scanTimeMs.max} ms for the slowest jar.`);
writeFileSync(join(out, "README.md"), md.join("\n") + "\n");
console.log(md.join("\n"));
