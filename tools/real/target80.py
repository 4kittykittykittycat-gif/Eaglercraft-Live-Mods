"""Scores real-client results against tools/real/target-80.txt (docs/PLAN-80.md).

  python3 -I tools/real/target80.py <results ref or dir>...   e.g. origin/real-results origin/real-results-lab-weave

Reads every in-world.json, keeps each mod's best outcome across the inputs (one build's shards; several
refs = several lanes), and prints how many targets are fully working, then each missing target's blockers.
"""
import json, os, re, subprocess, sys
here = os.path.dirname(os.path.abspath(__file__))
targets = [w for l in open(os.path.join(here, "target-80.txt")) if not l.startswith("#") for w in l.split()]

def worlds(src):
    if os.path.isdir(src):
        for root, _, fs in os.walk(src):
            for f in fs:
                if f == "in-world.json":
                    yield json.load(open(os.path.join(root, f)))
        return
    git = ["git", "-C", os.path.dirname(os.path.dirname(here))]
    for f in subprocess.run(git + ["ls-tree", "-r", "--name-only", src], capture_output=True, text=True).stdout.split():
        if f.endswith("in-world.json"):
            yield json.loads(subprocess.run(git + ["show", f"{src}:{f}"], capture_output=True, text=True).stdout)

def kind(x):
    for k, pat in [("hook", r"no hook (in|for)"), ("member", r"is not exposed|not readable|needs net/|needs net\."), ("peer", r"extends .* which this build"),
                   ("security", r"SECURITY|blocked"), ("registry", r"frozen|not registered"), ("jdk", r"is not available|needs java|needs it\.|needs org\."),
                   ("inject-point", r"\(@\w+: [a-z]")]:
        if re.search(pat, x):
            return k
    return "mod error"

best = {}
for src in sys.argv[1:]:
    for mods in worlds(src):
        for m in mods:
            blockers = m["partsOff"] + m["errors"]
            score = (0 if m["status"] == "active" and not m["strikes"] and not m["partsOff"] else 1 if m["status"] == "active" else 2, len(blockers))
            if m["id"] not in best or score < best[m["id"]][0]:
                best[m["id"]] = (score, m["status"], blockers)
full = [t for t in targets if t in best and best[t][0][0] == 0]
print(f"TARGET 80: {len(full)}/{len(targets)} fully working")
for t in targets:
    if t in full:
        continue
    if t not in best:
        print(f"  {t}: not in a world in these results")
        continue
    _, status, blockers = best[t]
    print(f"  {t}: {status}, {len(blockers)} blocker(s)")
    for b in blockers[:6]:
        print(f"      [{kind(b)}] {b[:200]}")
