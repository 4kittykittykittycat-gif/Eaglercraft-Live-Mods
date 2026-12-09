#!/usr/bin/env python3
"""Downloads Fabric 26.2 mods from Modrinth with their required dependencies.

    python3 -I tools/real/modrinth-fetch.py <out dir> <slug>...

Each file is checked against Modrinth's SHA-512 and saved as <slug>.jar. Required dependencies are
followed (Fabric API is skipped: the page provides a live edition). Prints one line per jar.
Downloaded jars are data: nothing here runs them.
"""
import hashlib
import json
import os
import sys
import urllib.parse
import urllib.request

API = "https://api.modrinth.com/v2"
SKIP = {"fabric-api", "P7dR8mSH"}  # Fabric API: provided live by the page


def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": "eaglercraft-live-mods-ci (github.com/4kittykittykittycat-gif/Eaglercraft-Live-Mods)"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read()


# Optional pins (LM_MODS_PIN: lines "slug version_number"): those versions instead of the newest, so a
# lab run downloads what its cached build was made from (a new release changes the hook list and the
# build cache key: a full rebuild).
PINS = {}
if os.environ.get("LM_MODS_PIN") and os.path.exists(os.environ["LM_MODS_PIN"]):
    for line in open(os.environ["LM_MODS_PIN"]):
        w = line.split()
        if len(w) >= 2 and not line.startswith("#"):
            PINS[w[0]] = w[1]


def latest(project, slug=None):
    q = urllib.parse.urlencode({"loaders": json.dumps(["fabric"]), "game_versions": json.dumps(["26.2"])})
    vs = json.loads(get(f"{API}/project/{urllib.parse.quote(project)}/version?{q}"))
    pin = PINS.get(slug or project)
    if pin:
        hit = next((v for v in vs if v.get("version_number") == pin), None)
        if hit:
            return hit
        print(f"{slug or project}: pinned {pin} not found; using the newest")
    return vs[0] if vs else None


def main():
    out, slugs = sys.argv[1], sys.argv[2:]
    os.makedirs(out, exist_ok=True)
    queue = [(s, None) for s in slugs]
    seen = set()
    while queue:
        project, needed_by = queue.pop(0)
        if project in seen or project in SKIP:
            continue
        seen.add(project)
        try:
            slug = project if needed_by is None else json.loads(get(f"{API}/project/{urllib.parse.quote(project)}"))["slug"]
            if slug in SKIP or slug in seen and slug != project:
                continue
            seen.add(slug)
            v = latest(project, slug)
        except Exception as e:  # network or API trouble: report, carry on
            print(f"{project}: lookup failed ({e})")
            continue
        via = f" (needed by {needed_by})" if needed_by else ""
        if not v:
            print(f"{slug}: no fabric 26.2 version{via}")
            continue
        f = next((f for f in v["files"] if f.get("primary")), v["files"][0])
        try:
            data = get(f["url"])
        except Exception as e:
            print(f"{slug}: download failed ({e}){via}")
            continue
        if hashlib.sha512(data).hexdigest() != f["hashes"]["sha512"]:
            print(f"{slug}: sha512 mismatch, discarded{via}")
            continue
        with open(os.path.join(out, f"{slug}.jar"), "wb") as fh:
            fh.write(data)
        print(f"{slug} {v['version_number']} ({f['filename']}) sha512 OK{via}")
        for d in v.get("dependencies") or []:
            if d.get("dependency_type") == "required" and d.get("project_id"):
                queue.append((d["project_id"], slug))


if __name__ == "__main__":
    main()
