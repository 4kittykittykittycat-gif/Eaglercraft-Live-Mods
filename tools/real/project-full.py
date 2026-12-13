"""Strict projection: which mods the next build should get fully working, counting a mod only when EVERY
blocker it showed in the results is covered by a fix (the fix map counts a fix per blocker, and most mods
have several stacked: runs 48978382008, 48999130076 and 49045084209 each came in under its projection).

  python3 -I tools/real/project-full.py <results ref or dir> [--fixed tools/real/fixed-since-run.txt] [-v]

A blocker is covered when:
  - it's a game/library member the bridge lacked and build-must.txt now has it (as decl-from-refs will
    take it: client game or bridged-library owner, not in the run's javac exclusions), or
  - a line of the fixed file (one regex per line) matches its text (runtime and class library fixes), or
  - the mod's shard never reached a world and the mod was fully working in --prev (a previous run).
Mods whose blockers include an entrypoint crash are listed as "at risk": the rest of their setup never ran,
so they may have blockers no run has shown yet. The projection counts them; the floor doesn't.
"""
import json, os, re, subprocess, sys

here = os.path.dirname(os.path.abspath(__file__))
repo = os.path.dirname(os.path.dirname(here))
args = sys.argv[1:]


def opt(name, default):
    if name in args:
        i = args.index(name)
        v = args[i + 1]
        del args[i : i + 2]
        return v
    return default


fixed_file = opt("--fixed", os.path.join(here, "fixed-since-run.txt"))
prev_src = opt("--prev", None)
verbose = "-v" in args
args = [a for a in args if a != "-v"]
if not args:
    sys.exit(__doc__)
src = args[0]
excluded_ids = {w for l in open(os.path.join(here, "score-exclude.txt")) if not l.startswith("#") for w in l.split()}


def git_files(ref, suffix):
    if os.path.isdir(ref):
        for root, _, fs in os.walk(ref):
            for f in fs:
                if f.endswith(suffix):
                    yield os.path.relpath(os.path.join(root, f), ref), open(os.path.join(root, f), errors="replace").read()
        return
    names = subprocess.run(["git", "-C", repo, "ls-tree", "-r", "--name-only", ref], capture_output=True, text=True).stdout.split()
    for n in names:
        if n.endswith(suffix):
            yield n, subprocess.run(["git", "-C", repo, "show", f"{ref}:{n}"], capture_output=True, text=True, errors="replace").stdout


def mods_of(ref):
    best = {}
    for _, text in git_files(ref, "in-world.json"):
        try:
            mods = json.loads(text)
        except ValueError:
            continue
        for m in mods:
            if m["id"].startswith("livemods") or m["id"] == "hello" or m["id"] in excluded_ids:
                continue
            b = m["partsOff"] + m["errors"]
            if m["status"] != "active" and m.get("reason"):
                b = [m["reason"]] + b
            full = m["status"] == "active" and not m["strikes"] and not m["partsOff"]
            if m["id"] not in best or (full and not best[m["id"]]["full"]):
                best[m["id"]] = {"full": full, "blockers": b}
    for _, text in git_files(ref, "real-mods.json"):
        try:
            mods = json.loads(text)
        except ValueError:
            continue
        for m in mods if isinstance(mods, list) else []:
            i = m.get("id") or (m.get("jar") or "").replace(".jar", "")
            if i and i not in best and i not in excluded_ids and not i.startswith("livemods"):
                r = m.get("reason") or ""
                if m.get("status") == "active":
                    r = "loaded, but its shard never reached a world (not measured)"
                best[i] = {"full": False, "blockers": [r]}
    return best


now = mods_of(src)
prev = mods_of(prev_src) if prev_src else {}

# Full blocker texts (in-world.json cuts them): every shard's console, lines per mod. And mods whose every
# strike came from a mixin handler before the batch's entrypoints ran (runtime.ts awaitingInit: those
# handlers now wait, so the strikes don't happen; what the mod does after its setup is still unseen).
logs = {}
premature = set()
for name, text in git_files(src, "console.log"):
    end = next((int(m.group(1)) for l in text.splitlines() for m in [re.match(r"\[(\d+)s\] log: \[modlab\] (?!hello)[\w.-]+\.jar: \S+ [A-Z_]+ ", l)] if m), None)
    strikes = {}
    for l in text.splitlines():
        m = re.match(r"\[(\d+)s\] log: \[modlab\] ([\w.-]+): strike \w+ in (.*)", l)
        if m:
            strikes.setdefault(m.group(2), []).append(end is not None and int(m.group(1)) < end and not m.group(3).startswith("entrypoint"))
    premature.update(k for k, v in strikes.items() if v and all(v))
    for line in text.splitlines():
        m = re.search(r"\[mod ([\w.-]+)\]|\[modlab\] ([\w.-]+):", line)
        if m:
            logs.setdefault(m.group(1) or m.group(2), []).append(line)

LIB = ("com/google/gson/", "com/google/common/collect/", "com/google/common/base/", "org/joml/", "it/unimi/dsi/fastutil/")
must = set()
noinline = set()
for l in open(os.path.join(here, "build-must.txt")):
    p = l.split()
    if len(p) >= 3 and p[0] == "member" and ((p[1].startswith(("net/minecraft/", "com/mojang/")) and not p[1].startswith("net/minecraft/server/")) or p[1].startswith(LIB) or p[1].startswith("net/minecraft/server/packs/")):
        must.add(f"{p[1]}.{p[2]}")
        must.add(f"{p[1]}.{p[2].split('(')[0].split(':')[0]}")
    elif len(p) >= 2 and p[0] == "noinline":
        noinline.add(p[1])
# Lines the run itself was built with: a member it still lacked despite one of these didn't reach the
# bridge that way (a synthetic field, a dropped owner), so the same line again isn't a fix.
prev_must = set()
prev_noinline = set()
prev_file = os.path.join(here, "build-must-prev.txt")
if os.path.exists(prev_file):
    for l in open(prev_file):
        p = l.split()
        if len(p) >= 3 and p[0] == "member":
            prev_must.add(f"{p[1]}.{p[2]}")
            prev_must.add(f"{p[1]}.{p[2].split('(')[0].split(':')[0]}")
        elif len(p) >= 2 and p[0] == "noinline":
            prev_noinline.add(p[1])
excl = set()
for _, text in git_files(src, "excluded-bridge.txt"):
    excl.update(l.strip() for l in text.splitlines() if l.strip())
fixed = [re.compile(l.strip()) for l in open(fixed_file) if l.strip() and not l.startswith("#")] if os.path.exists(fixed_file) else []

MEMBER_RES = [
    re.compile(r"it uses (net\.minecraft\.[\w.$]+?\.[\w$<>]+(?:\([^)]*\)[^\s,]*|:[^\s,]+)), which the build's bridge"),
    re.compile(r"\(needs ([\w.$]+\.[\w$<>]+(?:\([^)]*\)[^\s)]*|:[^\s)]+)?)\)"),
    re.compile(r"game (?:method|field) ([\w/$]+\.[\w$<>]+(?:\([^)]*\)\S*|:\S+)) is not (?:exposed|readable|writable)"),
    re.compile(r"its lambda or method reference ([\w.$]+\.lambda\$[\w$]+) isn't in the build's bridge"),
]


def norm_member(x):
    """owner/with/slashes.name(desc with slashes) from a dotted or slashed spelling."""
    cut = min([i for i in (x.find("("), x.find(":")) if i >= 0] or [len(x)])
    head, rest = x[:cut], x[cut:]
    m = re.match(r"^([\w./$]+)[./]([\w$<>]+)$", head)
    if not m:
        return None
    rest = re.sub(r"L([\w.$]+);", lambda t: "L" + t.group(1).replace(".", "/") + ";", rest)
    return m.group(1).replace(".", "/") + "." + m.group(2) + rest


def members_in(text):
    out = []
    for r in MEMBER_RES:
        for m in r.finditer(text):
            x = norm_member(m.group(1))
            if x:
                out.append(x)
    return out


def covered(blocker, mod, depth=0):
    """(True/False, why) for one blocker: the full text is the first log line of the mod that starts the same."""
    full = blocker
    stem = blocker[:80]
    # The log's own line for this blocker: the same start, or (a part off at a game method) a line about
    # that method ("Owner.method" -> ".../Owner.method(") that says why.
    head = re.match(r"^([\w$]+)\.([\w$<>]+) \(", blocker)
    handler = re.search(r"\(@\w+: ([\w/$]+\.[\w$]+)\(", blocker)
    for line in logs.get(mod, []):
        if stem in line or (head and f"/{head.group(1)}.{head.group(2)}(" in line and "part off" in line) or (handler and f"{handler.group(1)}(" in line and "part off" in line):
            full = line
            break
    for r in fixed:
        if r.search(full):
            return True, f"fixed: {r.pattern[:50]}"
    if re.match(r"disabled after \d+ strikes", blocker) and mod in premature:
        return True, "its strikes all came before its entrypoints ran (handlers now wait)"
    mem = members_in(full)
    if mem:
        missing = [m for m in mem if m not in must or m in excl or m in prev_must or m.split("(")[0].split(":")[0] in prev_must]
        if not missing:
            return True, "members in build-must"
        return False, "member(s) not in the build: " + ", ".join(missing)
    m = re.search(r"whose own body \(([\w.$]+)\.([\w$<>]+)\(", full) or re.search(r"live weaving ([\w/$]+)\.([\w$<>]+)\(.*no redirect slot", full)
    if m:
        key = f"{m.group(1).replace('/', '.')}.{m.group(2)}"
        # A new noinline line: the method gets a function of its own (a slot, an exported body). One the run
        # already had and still lacked doesn't work that way (TeaVM keeps it inlined or virtual).
        if key in noinline and key not in prev_noinline:
            return True, f"noinline {key} (new)"
        return False, f"needs a redirect slot / own body ({key}); " + ("noinline didn't give one last run" if key in prev_noinline else "no noinline line")
    if "never reached a world" in full:
        p = prev.get(mod) if depth == 0 else None
        if not p:
            return False, "its shard never reached a world (no earlier run to go by)"
        if p["full"]:
            return True, "was fully working in --prev"
        # Not measured here: go by its blockers in the earlier run.
        rest = [covered(b, mod, depth + 1) for b in p["blockers"]]
        return (True, "its --prev blockers are all covered") if all(ok for ok, _ in rest) else (False, "its --prev blockers: " + "; ".join(w for ok, w in rest if not ok))
    return False, "no fix matches"


floor, risky, out = [], [], []
for mod, v in sorted(now.items()):
    if v["full"]:
        continue
    res = [(b, *covered(b, mod)) for b in v["blockers"]] or [("?", False, "no blockers listed")]
    if all(ok for _, ok, _ in res):
        # An entrypoint crash or a refusal at load: the rest of the mod never ran here.
        seen = [b for b, _, _ in res] + (prev.get(mod, {}).get("blockers", []) if any("never reached a world" in b for b, _, _ in res) else [])
        crash = mod in premature or any(why.startswith("noinline") for _, _, why in res) or any(re.match(r"(UNCAUGHT|UNSUPPORTED|INTERNAL|SECURITY) entrypoint|requires mod |defines classes", b) for b in seen)
        (risky if crash else floor).append(mod)
    out.append((mod, res))

full_now = sum(1 for v in now.values() if v["full"])
print(f"PROJECTION (strict): {full_now} fully working now; every blocker covered for {len(floor) + len(risky)} more")
print(f"  floor: {full_now + len(floor)}  ({len(floor)}: {', '.join(floor)})")
print(f"  with entrypoint-crash mods (their later setup never ran, so unseen blockers may remain): {full_now + len(floor) + len(risky)}  (+{len(risky)}: {', '.join(risky)})")
near = sorted(((sum(1 for _, ok, _ in res if not ok), mod, res) for mod, res in out if not all(ok for _, ok, _ in res)), key=lambda t: (t[0], t[1]))
print("closest (blockers still uncovered):")
for n, mod, res in near:
    if n > int(os.environ.get('NEAR', '2')):
        break
    print(f"  {mod}: {n} left: " + " | ".join(f"{b[:90]} -> {why[:110]}" for b, ok, why in res if not ok))
if verbose:
    for mod, res in out:
        print(f"  {mod}:")
        for b, ok, why in res:
            print(f"      [{'ok' if ok else '--'}] {b[:140]}  -> {why}")
