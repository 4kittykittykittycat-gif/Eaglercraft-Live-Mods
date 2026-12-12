"""Every blocker of every mod, as the fixes that remove them, and the shortest path to more mods fully working.

  python3 -I tools/real/fix-map.py <results ref or dir> [--goal 40] [--md out.md] [--json out.json]
      e.g. python3 -I tools/real/fix-map.py origin/real-results-lab-eighty --md fix-map.md

What it reads (all optional except the run's own records):
  - every shard's in-world.json and real-mods.json: each mod's status, parts off and errors (all of them,
    not the first six target80.py prints);
  - every shard's console.log: each "part off:" and "strike" line, so nothing a mod hit is missed;
  - mod-refs.json (the run's static census, tools/mod-refs.ts): Java library calls the runtime lacks and
    game members the scan found missing, for mods the run never got far enough to show ("predicted").

Every blocker becomes a fix key ("member net/minecraft/X.y(desc)", "site Owner.method @INVOKE target",
"jdk java/util/Map.ofEntries(...)", "crash NullPointerException @ mod.Class.method"...), marked runtime
(page/runtime code, no client build) or build (the next client build: bridge members, peers, redirect
slots). A mod is fully working when its set is empty. The plan completes the cheapest mods first (a fix
shared with mods already done costs nothing more) until the goal, and lists the fixes in that order:
fix those and that many more mods have nothing left (as far as this run could see).
"""
import tempfile, subprocess
import collections, json, os, re, subprocess, sys

here = os.path.dirname(os.path.abspath(__file__))
repo = os.path.dirname(os.path.dirname(here))
args = sys.argv[1:]


def opt(name, default=None):
    if name in args:
        i = args.index(name)
        v = args[i + 1]
        del args[i : i + 2]
        return v
    return default


goal = int(opt("--goal", "40"))
# --done FILE: regexes (one per line) of fix keys made since this run (ui-dev not built yet). They count
# as done in the plan and are marked, so the list says what is still left to do.
done_file = opt("--done", os.path.join(here, "fixed-since-run.txt"))
done_res = [re.compile(l.strip()) for l in open(done_file) if l.strip() and not l.startswith("#")] if done_file and os.path.exists(done_file) else []
# Build fixes already in tools/real/build-must.txt (in the next build whatever the bridge budget) count as
# done too: "member a.b.C.name" / "ctor a.b.C(...)" / "peer a.b.C" keys whose owner and name it lists.
must_keys = set()
must_file = os.path.join(here, "build-must.txt")
# What the run's own build already had (build-must-prev.txt, copied when build-must.txt is regenerated):
# still failing with it in, so not done by being listed again.
prev_file = os.path.join(here, "build-must-prev.txt")
prev_lines = set(l.strip() for l in open(prev_file)) if os.path.exists(prev_file) else set()
must_lines = []
if done_file and done_file != "/dev/null" and os.path.exists(must_file):
    for l in open(must_file):
        if l.strip() in prev_lines:
            continue
        must_lines.append(l.strip())
        p_ = l.split()
        if len(p_) >= 3 and p_[0] == "member":
            nm = re.split(r"[(:]", p_[2])[0]
            must_keys.add(("ctor" if nm == "<init>" else "member", p_[1].replace("/", "."), nm))
        elif len(p_) >= 2 and p_[0] == "peer":
            must_keys.add(("peer", p_[1].replace("/", "."), ""))
def in_must(k):
    s_ = re.match(r"(slot|lambda) (\S+)", k)
    if s_:
        # "slot Owner.method" (short owner) / "lambda dotted.Owner.lambda$x": a noinline line for it.
        ref = s_.group(2).split("(")[0]
        return any(l.startswith("noinline ") and l.split()[1].endswith(ref) for l in must_lines)
    m = re.match(r"(member|ctor|peer|field) (\S+)", k)
    if not m: return False
    kind, ref = m.groups()
    if kind == "field": kind = "member"
    if kind == "peer": return ("peer", ref, "") in must_keys
    if kind == "ctor": return ("ctor", re.split(r"[(]", ref)[0], "<init>") in must_keys
    ref = re.split(r"[(:]", ref)[0]
    owner, _, name = ref.rpartition(".")
    return ("member", owner, name) in must_keys
is_done = lambda k: any(r.search(k) for r in done_res) or in_must(k)
md_out = opt("--md")
json_out = opt("--json")
if not args:
    sys.exit(__doc__)
src = args[0]
excluded = {w for l in open(os.path.join(here, "score-exclude.txt")) if not l.startswith("#") for w in l.split()}
git = ["git", "-C", repo]


def files(name):
    """(path, text) of every file with this name under the results (a dir or a git ref)."""
    if os.path.isdir(src):
        for root, _, fs in os.walk(src):
            for f in fs:
                if f == name:
                    yield os.path.join(root, f), open(os.path.join(root, f), errors="replace").read()
        return
    for f in subprocess.run(git + ["ls-tree", "-r", "--name-only", src], capture_output=True, text=True).stdout.split():
        if f.endswith("/" + name) or f == name:
            yield f, subprocess.run(git + ["show", f"{src}:{f}"], capture_output=True, text=True, errors="replace").stdout


def load(text):
    try:
        return json.loads(text)
    except ValueError:
        return None


DOT = lambda s: s.replace("/", ".")
SHORT = lambda c: c.rsplit("/", 1)[-1].rsplit(".", 1)[-1]


def fix_of(b):
    """One blocker text -> (fix key, 'runtime' | 'build' | 'mod' | 'none'). 'none': not fixable live (left out of the plan)."""
    b = b.strip()
    # The target runs to "; method" / ", ordinal" / ", desc" (it has its own ';').
    m = re.search(r"asked ([A-Z_]+)(?:, target (.+?))?(?:, ordinal \d+)?(?:, desc [^;]*)?; method", b) or re.search(r"asked ([A-Z_]+)()", b)
    head = re.match(r"([\w$.]+)\.([\w$<>]+) \(@?(\w+)", b)
    # Console lines: "live weaving net/x/Owner.method(desc): why" / "no hook for net/x/Owner.method(...)".
    con = re.search(r"(?:live weaving|no hook for|skipped) ([\w$/]+)\.([\w$<>]+)[(: ]", b)
    if not head and not con:
        # "no hook for net/x/Owner.Lnet/x/Owner;tick()V (inject)": a selector with its own owner.
        sel = re.search(r"(?:live weaving|no hook for|skipped) ([\w$/]+)\.L[\w$/]+;([\w$<>]+)", b)
        con = sel
    where = f"{head.group(1)}.{head.group(2)}" if head else f"{SHORT(con.group(1))}.{con.group(2)}" if con else ""
    if "no matching site in the game method" in b and m:
        t = (m.group(2) or "").strip()
        # One site seen: the weaver read a hooked method's stub, not its body (fixed: src/weave/live.ts bodyOf).
        kind = "stub-site" if re.search(r"; [01] site\(s\) seen", b) else "site-form" if t and not t.startswith("L") else "site"
        return f"{kind} {where} @{m.group(1)} {t}".strip(), "runtime"
    if "no such method in the game class" in b:
        return f"no-method {where}", "runtime"
    if "redirect slot" in b:
        return f"slot {where}", "build"
    mm = re.search(r"it uses (\S+?), which the build's bridge doesn't have", b)
    if mm:
        return f"member {mm.group(1)}", "build"
    # The "in world" summary cuts messages short: "it uses owner.member(desc)ret;" up to the cut or "; ".
    mm = re.search(r"live weaving: it uses ((?:net|com|it|org)\.[\w$.]+(?:\.<init>)?(?:\([^)]*\)[^;, ]*;?|:\[*L[\w/$]+;|:\[*[ZBCSIJFD]))", b)
    if mm and "." in mm.group(1):
        return f"member {mm.group(1)}", "build"
    mm = re.search(r"it calls super\.[\w$<>]+, whose own body \(([^)]+\)[^ #)]*)#direct\) the build's bridge doesn't have", b)
    if mm:
        return f"member {mm.group(1)}#direct", "build"
    mm = re.search(r"it calls ([\w$./<>]+), whose own body the build's bridge doesn't have", b)
    if mm:
        return f"member {mm.group(1)}#direct", "build"
    mm = re.search(r"lambda or method reference ([\w$./<>]+)", b)
    if mm:
        return f"lambda {mm.group(1)}", "build"
    if "server-side: only the integrated server" in b:
        return f"server {where}", "runtime"
    if "static initializers aren't woven" in b:
        return f"clinit {where.rsplit('.', 1)[0]}", "none"
    if "can pause the game" in b:
        return f"pause {where}", "runtime"
    if "isn't shipped for live weaving" in b:
        return f"not-shipped {where.rsplit('.', 1)[0]}", "build"
    if "sites aren't woven live yet" in b or "isn't woven live yet" in b:
        k = re.search(r"\((\w+) sites", b) or re.search(r"\((\w+) isn't", b)
        return f"weave-kind {k.group(1) if k else '?'}", "runtime"
    if "required, not in this game version" in b or "not in this game version" in b:
        return f"absent {where}", "none"
    if re.search(r"locals capture|@Local ", b):
        return f"locals {where}", "runtime"
    mm = re.search(r"requires mod \"([^\"]+)\"", b)
    if mm:
        return f"dep {mm.group(1)}", "mod"
    if "defines classes at runtime" in b:
        return ("define-class Lookup", "runtime") if "MethodHandles$Lookup" in b else ("define-class ClassLoader", "none")
    if re.search(r"NATIVE|VULKAN|native library", b):
        return "native", "none"
    if "adds items or blocks" in b or "frozen" in b or "intrusive holders" in b:
        return "registry (content added at run time)", "runtime"
    mm = re.search(r"mod class ([\w$.]+) extends ([\w$.]+), which this build can't subclass", b) or re.search(r"mod class extends ([\w$.]+), which can't be subclassed", b)
    if mm:
        return f"peer {DOT(mm.group(mm.lastindex))}", "build"
    mm = re.search(r"game method ([\w$/]+\.[\w$<>]+\([^)]*\)\S*) is not exposed", b)
    if mm:
        return f"member {DOT(mm.group(1))}", "runtime" if mm.group(1).startswith(("net/fabricmc/", "java/")) else "build"
    mm = re.search(r"new ([\w$./]+)(\([^)]*\)V)? is not exposed", b)
    if mm:
        return f"ctor {DOT(mm.group(1))}{mm.group(2) or ''}", "build"
    mm = re.search(r"game field ([\w$/]+\.[\w$]+:\S+) is not (?:writable|readable)", b)
    if mm:
        # Fabric API classes are the runtime's own (src/runtime/fabric.ts), not the build's.
        return f"field {DOT(mm.group(1))}", "runtime" if mm.group(1).startswith("net/fabricmc/") else "build"
    mm = re.search(r"needs (net[./][\w$./]+[.:][^ )]+)", b)
    if mm:
        return f"member {DOT(mm.group(1))}", "build"
    mm = re.search(r"(?:Java library method |needs |UNSUPPORTED: )((?:java|javax|org[./]apache|com[./]google|it[./]unimi)[\w$./]+(?:\([^ )]*\)?[^ ]*)?)(?: is not available)?", b)
    if mm and ("is not available" in b or "needs " in b or "not exposed" in b):
        return f"jdk {DOT(mm.group(1)).split(' ')[0]}", "runtime"
    mm = re.search(r"needs reflection into Java or the game \(([\w$.]+)\)", b)
    if mm:
        return f"security {mm.group(1)}", "runtime"
    mm = re.search(r"blocked: ([\w$.]+)", b)
    if mm:
        return f"security {mm.group(1)}", "runtime"
    mm = re.search(r"uncaught ([\w$.]+)(?:: (.*?))? \(at (?:\(game\) [\w$.]+ in )?([\w$./<>]+)", b)
    if mm:
        msg = re.sub(r"\"[^\"]*\"", '"…"', (mm.group(2) or "").strip())
        msg = re.sub(r"\d+", "N", msg)[:90]
        return f"crash {SHORT(mm.group(1))} @ {mm.group(3)}: {msg}".strip(": "), "mod"
    if "disabled after" in b:
        return None, None  # the strike lines say what; this line only counts them
    if "never reached a world" in b:
        return "no-world (shard)", "runtime"
    s = re.sub(r"\d+", "N", b)
    s = re.sub(r"[\w$]+(\.[\w$]+){2,}", "C", s)
    return f"other {s[:110]}", "runtime"


# ---------------------------------------------------------------------------------------------
# Evidence: records, console lines, static census

best = {}  # mod -> (rank, status) of its best record
blockers = collections.defaultdict(set)  # mod -> set of blocker texts (confirmed)
for _, text in files("in-world.json"):
    for m in load(text) or []:
        i = m.get("id", "")
        if not i or i.startswith("livemods") or i == "hello":
            continue
        rank = 0 if m["status"] == "active" and not m.get("strikes") and not m.get("partsOff") else 1 if m["status"] == "active" else 2
        if i not in best or rank < best[i][0]:
            best[i] = (rank, m["status"])
for _, text in files("in-world.json"):
    for m in load(text) or []:
        i = m.get("id", "")
        if i not in best or best[i][0] == 0:
            continue
        # Only the best record's kind of outcome counts (a stale rejected copy next to an active one doesn't).
        r = 0 if m["status"] == "active" and not m.get("strikes") and not m.get("partsOff") else 1 if m["status"] == "active" else 2
        if r != best[i][0]:
            continue
        for x in (m.get("partsOff") or []) + (m.get("errors") or []):
            blockers[i].add(x)
        if m["status"] != "active" and m.get("reason"):
            blockers[i].add(m["reason"])
unmeasured = set()
for _, text in files("real-mods.json"):
    d = load(text)
    for m in d if isinstance(d, list) else []:
        i = m.get("id") or (m.get("jar") or "").replace(".jar", "")
        if not i or i in best:
            continue
        best[i] = (3, m.get("status") or "?")
        if m.get("status") == "active":
            unmeasured.add(i)
            blockers[i].add("loaded, but its shard never reached a world (not measured)")
        else:
            blockers[i].update([m.get("reason") or ""] + (m.get("errors") or []))
# Console: every part off and strike, by mod (the records keep a capped list).
line_re = re.compile(r"\[(?:modlab|mod) ([\w.-]+)\] (?:part off: |strike \w+ in [^:]+: |[\w.-]+: strike \w+ in [^:]+: )(.*)")
strike_re = re.compile(r"\[modlab\] ([\w.-]+): strike \w+ in [^:]+: (.*)")
for _, text in files("console.log"):
    for line in text.splitlines():
        mm = strike_re.search(line) or line_re.search(line)
        if mm and mm.group(1) in best and best[mm.group(1)][0] != 0:
            blockers[mm.group(1)].add(mm.group(2)[:600])
# Static census: what the scan saw each mod reference that the runtime or the build lacks.
predicted = collections.defaultdict(set)
# Library gaps closed since the run: re-check the census against today's runtime (tools/jdk-covered.ts).
still_missing = None
if done_file and done_file != "/dev/null":
    for _, text in files("mod-refs.json"):
        try:
            with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
                tf.write(text)
            outp = subprocess.run(["node", "--experimental-transform-types", "--no-warnings", os.path.join(here, "jdk-recheck.ts"), tf.name], capture_output=True, text=True, timeout=300)
            if outp.returncode == 0:
                still_missing = set(outp.stdout.split())
        except Exception:
            pass
        break
for _, text in files("mod-refs.json"):
    for r in load(text) or []:
        i = r.get("modId")
        if not i or i not in best or best[i][0] == 0:
            continue
        for k in r.get("jdkMissing") or []:
            if still_missing is None or k in still_missing:
                predicted[i].add(f"jdk {DOT(k)}")
        for k in r.get("missing") or []:
            if k.startswith(("net/", "com/mojang/")):
                predicted[i].add(f"member {DOT(k)}")

# ---------------------------------------------------------------------------------------------
# Fix keys per mod

goal_mods = sorted(i for i in best if i not in excluded)
full = [i for i in goal_mods if best[i][0] == 0]
need = {}  # mod -> {fix key: kind}
for i in goal_mods:
    if best[i][0] == 0:
        continue
    ks = {}
    for b in blockers[i]:
        k, kind = fix_of(b)
        if k:
            ks[k] = kind
    # Predicted only where the run itself has no word of it (the record is what the run saw).
    for k in predicted[i]:
        if k not in ks:
            ks[k] = "build" if k.startswith("member") else "runtime"
            ks[k + " (predicted)"] = ks.pop(k)
    need[i] = ks or {"unknown (no blocker recorded)": "runtime"}

# "requires mod X": the library has to work first. Its own fixes stand in for the dependency (recursively);
# a library the run doesn't have at all is a catalog addition.
def expand(i, seen=()):
    out = {}
    for k, v in need.get(i, {}).items():
        if k.startswith("dep "):
            dep = k[4:]
            lib = next((x for x in best if x == dep), None)
            if lib is None:
                out[f"catalog: add mod {dep}"] = "mod"
            elif best[lib][0] == 0 or lib in seen:
                continue  # works already (the record was stale) or a cycle
            else:
                out.update(expand(lib, seen + (i,)) or {f"library {lib} (no blocker recorded)": "runtime"})
        else:
            out[k] = v
    return out


need = {i: expand(i) for i in need}
fixable = {i: ks for i, ks in need.items() if "none" not in ks.values()}
blocked_for_good = sorted(i for i in need if i not in fixable)
users = collections.defaultdict(set)
for i, ks in need.items():
    for k in ks:
        users[k].add(i)

# Plan: the mod with the fewest fixes still open next; its fixes join the plan (shared ones are free).
# Library gaps the run hit that today's runtime answers (tools/jdk-covered.ts), done like the census ones.
if done_file and done_file != "/dev/null":
    log_jdk = sorted({k[4:].replace(".", "/", k[4:].count(".")) for ks in fixable.values() for k in ks if k.startswith("jdk ") and "(" in k})
    try:
        with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False) as tf:
            tf.write("\n".join(log_jdk))
        outp = subprocess.run(["node", "--experimental-transform-types", "--no-warnings", os.path.join(here, "jdk-recheck.ts"), "--covered", tf.name], capture_output=True, text=True, timeout=300)
        covered_now = set(outp.stdout.split()) if outp.returncode == 0 else set()
    except Exception:
        covered_now = set()
    _is_done0 = is_done
    def is_done(k, _d=_is_done0):
        if _d(k):
            return True
        if k.startswith("jdk ") and "(" in k:
            dotted = k[4:].split(" ")[0]
            head, _, tail = dotted.partition("(")
            slashed = head.replace(".", "/") + "(" + tail.replace(".", "/")
            # owner/Class.member: the last "/" before the member name is a "."
            i = slashed.rfind("/", 0, slashed.index("("))
            key = slashed[:i] + "." + slashed[i + 1:]
            return key in covered_now
        return False
done_fixes, plan, completed = {k for ks in fixable.values() for k in ks if is_done(k)}, [], []
left = dict(fixable)
for x in [x for x in left if set(left[x]) <= done_fixes]:
    completed.append((x, 0))
    del left[x]
while left and len(completed) < goal:
    i = min(left, key=lambda x: (len(set(left[x]) - done_fixes), -sum(len(users[k]) for k in left[x]), x))
    new = sorted(set(left[i]) - done_fixes, key=lambda k: (-len(users[k]), k))
    for k in new:
        done_fixes.add(k)
        plan.append(k)
    now = [x for x in left if set(left[x]) <= done_fixes]
    if not new and not now:
        break
    for x in now:
        completed.append((x, len(plan)))
        del left[x]

kind_of = {k: v for ks in need.values() for k, v in ks.items()}
by_cat = collections.Counter(k.split(" ", 1)[0] for k in plan)
by_kind = collections.Counter(kind_of[k] for k in plan)

# ---------------------------------------------------------------------------------------------
# Output

out = []
P = out.append
P(f"# Fix map: {len(full)}/{len(goal_mods)} fully working now; path to +{goal}\n")
P(f"Source: `{src}`. Mods with blockers: {len(need)} ({len(blocked_for_good)} have one that can't be fixed live; {len(unmeasured)} weren't measured in a world).\n")
P(f"## Path to +{len(completed)} mods: {len(plan)} fixes still to do\n")
if done_res:
    already = [x for x, n in completed if n == 0]
    P(f"Fixes made since this run (`{os.path.basename(done_file)}`) cover {sum(1 for k in kind_of if is_done(k))} fix keys; with them alone {len(already)} more mods have nothing left: {', '.join(already)}.\n")
P(f"By kind: {', '.join(f'{k} {n}' for k, n in by_kind.most_common())}. By category: {', '.join(f'{k} {n}' for k, n in by_cat.most_common())}.\n")
P("| # | Fix | Kind | Mods using it | Completes |")
P("|---|---|---|---|---|")
done_at = collections.defaultdict(list)
for x, n in completed:
    done_at[n].append(x)
for n, k in enumerate(plan, 1):
    P(f"| {n} | `{k.replace('|', '/')[:150]}` | {kind_of[k]} | {len(users[k])} | {', '.join(done_at.get(n, []))} |")
P("\n## Mods by how many fixes they still need\n")
for i in sorted(fixable, key=lambda x: (len(fixable[x]), x)):
    P(f"- **{i}** ({len(fixable[i])}): " + "; ".join(f"`{k[:120]}` ({v})" for k, v in sorted(fixable[i].items())))
P("\n## The fixes that reach the most mods\n")
for k, us in sorted(users.items(), key=lambda kv: (-len(kv[1]), kv[0]))[:60]:
    P(f"- {len(us)} mods: `{k[:150]}` ({kind_of[k]}): {', '.join(sorted(us)[:12])}")
P("\n## Can't be fixed live\n")
for i in blocked_for_good:
    P(f"- {i}: " + "; ".join(k for k, v in need[i].items() if v == "none"))
text = "\n".join(out) + "\n"

n0 = sum(1 for _, n in completed if n == 0)
print(f"FIX MAP: {len(full)}/{len(goal_mods)} fully working; done since the run: +{n0} mods; {len(plan)} more fixes complete {len(completed) - n0} more ({', '.join(f'{k} {n}' for k, n in by_kind.most_common())})")
for n, k in enumerate(plan[:25], 1):
    print(f"  {n:3d}. [{kind_of[k]}] {k[:140]}  ({len(users[k])} mods){'  -> ' + ', '.join(done_at[n]) if n in done_at else ''}")
if md_out:
    open(md_out, "w").write(text)
    print(f"wrote {md_out}")
if json_out:
    json.dump({"fully": full, "plan": [{"fix": k, "kind": kind_of[k], "mods": sorted(users[k])} for k in plan], "completed": [{"mod": x, "afterFix": n} for x, n in completed], "need": need, "unfixable": blocked_for_good}, open(json_out, "w"), indent=1)
    print(f"wrote {json_out}")
