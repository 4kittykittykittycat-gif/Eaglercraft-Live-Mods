"""Scores real-client results: the 80 targets (tools/real/target-80.txt) or every mod (--all).

  python3 -I tools/real/target80.py [--all] [--md out.md] <results ref or dir>...
      e.g. origin/real-results origin/real-results-lab-eighty

Reads every shard's in-world.json (mods in a world) and real-mods.json (every mod imported, stopped ones
too), keeps each mod's best outcome across the inputs (one build's shards; several refs = several lanes),
and prints how many are fully working (active, 0 strikes, 0 parts off), the blockers by kind, and each
missing mod's blockers. --md also writes them as a table (docs/TASKS-90.md A1/A4).
"""
import collections, json, os, re, subprocess, sys

here = os.path.dirname(os.path.abspath(__file__))
args = sys.argv[1:]
all_mods = "--all" in args
md_out = None
if "--md" in args:
    md_out = args[args.index("--md") + 1]
    del args[args.index("--md") : args.index("--md") + 2]
args = [a for a in args if a != "--all"]
targets = [w for l in open(os.path.join(here, "target-80.txt")) if not l.startswith("#") for w in l.split()]
# Left out of the score (score-exclude.txt): Sodium, Iris and mods that only load with them.
excluded = {w for l in open(os.path.join(here, "score-exclude.txt")) if not l.startswith("#") for w in l.split()}
git = ["git", "-C", os.path.dirname(os.path.dirname(here))]


def files(src, name):
    if os.path.isdir(src):
        for root, _, fs in os.walk(src):
            for f in fs:
                if f == name:
                    yield json.load(open(os.path.join(root, f)))
        return
    for f in subprocess.run(git + ["ls-tree", "-r", "--name-only", src], capture_output=True, text=True).stdout.split():
        if f.endswith("/" + name) or f == name:
            out = subprocess.run(git + ["show", f"{src}:{f}"], capture_output=True, text=True).stdout
            try:
                yield json.loads(out)
            except ValueError:
                pass


def kind(x):
    for k, pat in [("hook", r"no hook (in|for)"), ("absent", r"not in this game version"), ("member", r"is not exposed|not readable|needs net/|needs net\."),
                   ("peer", r"extends .* which this build|can't subclass"), ("account", r"the player's account"), ("security", r"SECURITY|blocked"),
                   ("registry", r"frozen|not registered"), ("jdk", r"is not available|needs java|needs it\.|needs org\."), ("suspend", r"can pause the game"),
                   ("inject-point", r"\(@\w+: [a-z]"), ("dependency", r"requires mod"), ("defines classes", r"defines classes at runtime"),
                   ("native", r"NATIVE|VULKAN|native"), ("no world", r"never reached a world")]:
        if re.search(pat, x):
            return k
    return "mod error"


best = {}
for src in args:
    for mods in files(src, "in-world.json"):
        for m in mods:
            if m["id"].startswith("livemods") or m["id"] == "hello":
                continue
            blockers = m["partsOff"] + m["errors"]
            if m["status"] != "active" and m.get("reason"):
                blockers = [m["reason"]] + blockers
            score = (0 if m["status"] == "active" and not m["strikes"] and not m["partsOff"] else 1 if m["status"] == "active" else 2, len(blockers))
            if m["id"] not in best or score < best[m["id"]][0]:
                best[m["id"]] = (score, m["status"], blockers)
    # Mods that never got into a world: rejected or stopped at import.
    for mods in files(src, "real-mods.json"):
        for m in mods if isinstance(mods, list) else []:
            i = m.get("id") or (m.get("jar") or "").replace(".jar", "")
            if not i or i in best:
                continue
            reason = m.get("reason") or ""
            if m.get("status") == "active":
                reason = "loaded, but its shard never reached a world (not measured)"
            best[i] = ((3, 99), m.get("status") or "?", [reason] + (m.get("errors") or [])[-2:])

goal = [t for t in (sorted(best) if all_mods else targets) if t not in excluded]
full = [t for t in goal if t in best and best[t][0][0] == 0]
label = "ALL" if all_mods else "TARGET 80"
print(f"{label}: {len(full)}/{len(goal)} fully working (90% = {round(len(goal) * 0.9)}; {len(excluded)} left out: score-exclude.txt)")
kinds = collections.Counter()
for t in goal:
    if t in best and best[t][0][0] != 0:
        for k in {kind(b) for b in best[t][2]} or {"?"}:
            kinds[k] += 1
print("blockers by kind (mods): " + ", ".join(f"{k} {n}" for k, n in kinds.most_common()))
rows = []
for t in goal:
    if t in full:
        continue
    if t not in best:
        print(f"  {t}: not seen in these results")
        rows.append((t, "not seen", []))
        continue
    _, status, blockers = best[t]
    rows.append((t, status, blockers))
    print(f"  {t}: {status}, {len(blockers)} blocker(s)")
    for b in blockers[:6]:
        print(f"      [{kind(b)}] {b[:200]}")
if md_out:
    with open(md_out, "w") as f:
        f.write(f"# Blockers: {label} {len(full)}/{len(goal)} fully working\n\n")
        f.write("Blockers by kind (mods): " + ", ".join(f"{k} {n}" for k, n in kinds.most_common()) + "\n\n")
        f.write("| Mod | Status | Blockers |\n|---|---|---|\n")
        for t, status, blockers in rows:
            cell = "<br>".join(f"[{kind(b)}] " + b.replace("|", "\\|")[:300] for b in blockers[:8]) or "-"
            f.write(f"| {t} | {status} | {cell} |\n")
        f.write("\nFully working: " + ", ".join(full) + "\n")
    print(f"wrote {md_out}")
