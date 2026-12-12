"""The build side of the fix map: game members, peers and redirect slots the next client build must have.

  python3 -I tools/real/build-must.py <results ref or dir> [--goal 80] [--out tools/real/build-must.txt]

Runs tools/real/fix-map.py on the results (no done list: the plan from that run), keeps its "build"
fixes, and writes them as lines the build tools read:
  member <owner/with/slashes> <name(desc)|name:desc>   decl-from-refs.ts: in the bridge whatever the budget
  peer <owner>                                         decl-from-refs.ts: a peer (client classes)
  noinline <dotted.Owner.method>                       no-inline-list.ts: a function of its own (redirect slot)
Member descriptors come from the run's mod-refs.json (the fix map's keys are dotted and some lack them).
The file is in the build's inputs (hooks.full.decl.json and no-inline.txt change), so the next lab run
with it is a full build.
"""
import json, os, re, subprocess, sys, tempfile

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


goal = opt("--goal", "80")
out_path = opt("--out", os.path.join(here, "build-must.txt"))
if not args:
    sys.exit(__doc__)
src = args[0]
tmp = tempfile.mkdtemp()
subprocess.run([sys.executable, "-I", os.path.join(here, "fix-map.py"), src, "--goal", goal, "--done", "/dev/null", "--json", os.path.join(tmp, "fm.json")], check=True, capture_output=True)
plan = json.load(open(os.path.join(tmp, "fm.json")))["plan"]


def read(name):
    if os.path.isdir(src):
        p = os.path.join(src, name)
        return open(p).read() if os.path.exists(p) else ""
    return subprocess.run(["git", "-C", repo, "show", f"{src}:{name}"], capture_output=True, text=True).stdout


refs = json.loads(read("mod-refs.json") or "[]")
# Every game member any mod references, by "owner.name" (slashes) -> exact members ("name(desc)" / "name:desc").
known = {}
for r in refs:
    for m in r.get("gameMethods") or []:
        head, desc = m.split("(", 1)
        o, n = head.rsplit(".", 1)
        known.setdefault(f"{o}.{n}", set()).add(f"{n}({desc}")
    for f in r.get("gameFields") or []:
        head, desc = f.split(":", 1)
        o, n = head.rsplit(".", 1)
        known.setdefault(f"{o}.{n}", set()).add(f"{n}:{desc}")
    # Mixin shadows / accessors: "Lowner;.name:desc" or "Lowner;.name(desc)" (fields mods reach that way).
    for sh in r.get("shadows") or []:
        m = re.match(r"L([\w/$]+);\.([\w$]+)([(:].*)$", sh)
        if m:
            o, n, d = m.groups()
            known.setdefault(f"{o}.{n}", set()).add(f"{n}{d}")


def slashed(dotted_owner_name):
    """'net.minecraft.x.Y$Z.name' -> ('net/minecraft/x/Y$Z', 'name')."""
    o, n = dotted_owner_name.rsplit(".", 1)
    return o.replace(".", "/"), n


lines, notes = [], []
for p in plan:
    if p["kind"] != "build":
        continue
    fix = p["fix"].replace(" (predicted)", "")
    cat, _, what = fix.partition(" ")
    if cat in ("member", "field", "ctor"):
        what = what.split("#")[0]
        head = re.split(r"[(:]", what, maxsplit=1)[0]
        owner, name = slashed(head)
        if cat == "ctor":
            name = "<init>"
            owner = head.replace(".", "/")
        exact = known.get(f"{owner}.{name}")
        # The key's own descriptor when it has one ("name(desc)" / "name:desc", dotted in the fix map).
        tail = what[len(head):]
        if tail and not exact:
            exact = {name + tail.replace(".", "/")}
        elif tail and exact:
            exact = {m for m in exact if m == name + tail.replace(".", "/")} or exact
        if exact:
            lines += [f"member {owner} {m}" for m in sorted(exact)]
        elif "/" in owner and not owner.startswith("super") and "#" not in name:
            # Name only: hookgen expands it to every method/field of that name in the game class (the real
            # build runs it --lenient, so a name it can't find is skipped, not fatal).
            lines.append(f"member {owner} {name}")
            notes.append(f"# name only (no descriptor in mod-refs): {fix}")
        else:
            notes.append(f"# no descriptor in mod-refs for {fix}")
    elif cat == "peer":
        lines.append(f"peer {what.replace('.', '/')}")
    elif cat in ("slot", "lambda"):
        lines.append(f"noinline {what.split('(')[0].replace('/', '.')}" if cat == "lambda" else f"noinline {what}")
    elif cat == "not-shipped":
        notes.append(f"# class not shipped for live weaving: {what}")
    else:
        notes.append(f"# build fix not mapped: {fix}")

# Slots: "Owner.method" from the fix map is the short owner; resolve it against mod-refs owners.
owners = {k.rsplit(".", 1)[0] for k in known}
# Every game class the build knows (the run's hook table and weave lists), for owners mods don't name.
for name in ("hooked/hooktable.json", "weave-hooks.json", "weave-hooks.skipped.json"):
    for text in [read(name)]:
        owners |= set(re.findall(r'"?(net/minecraft/[A-Za-z0-9_/$]+)[.:"]', text))
resolved = []
for l in lines:
    if l.startswith("noinline ") and "/" not in l and l.count(".") == 1:
        short, meth = l[9:].split(".")
        full = sorted(o for o in owners if o.rsplit("/", 1)[-1] == short)
        if full:
            resolved += [f"noinline {o.replace('/', '.')}.{meth}" for o in full]
        else:
            notes.append(f"# slot owner not found: {short}.{meth}")
        continue
    resolved.append(l)

# Keep what the previous build had (build-must-prev.txt): dropping a line would undo a fix that works.
prev = os.path.join(os.path.dirname(os.path.abspath(__file__)), "build-must-prev.txt")
if os.path.exists(prev):
    resolved += [l.strip() for l in open(prev) if l.strip() and not l.startswith("#")]
# A member must be a name, name(desc)ret or name:desc; a cut descriptor ("updateSimulation(I", from a
# truncated log line, run 49024177721) failed the whole build in hookgen: keep the name only.
def _valid_member(line):
    p_ = line.split()
    if len(p_) < 3 or p_[0] != "member":
        return line
    m = p_[2]
    if "(" in m and not re.fullmatch(r"[^(]+\((\[*([ZBCSIJFD]|L[^;]+;))*\)(V|\[*([ZBCSIJFD]|L[^;]+;))", m):
        return f"member {p_[1]} {m.split('(')[0]}"
    if ":" in m and not re.fullmatch(r"[^:]+:\[*([ZBCSIJFD]|L[^;]+;)", m):
        return f"member {p_[1]} {m.split(':')[0]}"
    return line
extra = os.path.join(os.path.dirname(os.path.abspath(__file__)), "build-must-extra.txt")
if os.path.exists(extra):
    resolved += [l.strip() for l in open(extra) if l.strip() and not l.startswith("#")]

resolved = [_valid_member(l) for l in resolved]
text = "# Build fixes from the fix map (tools/real/build-must.py " + src + " --goal " + goal + "). Read by\n"
text += "# decl-from-refs.ts (member/peer lines) and no-inline-list.ts (noinline lines). Regenerate after a run.\n"
text += "\n".join(sorted(set(resolved))) + "\n" + ("\n".join(notes) + "\n" if notes else "")
open(out_path, "w").write(text)
print(f"build-must: {len(set(resolved))} line(s) from {sum(1 for p in plan if p['kind'] == 'build')} build fix(es); {len(notes)} note(s) -> {out_path}")
