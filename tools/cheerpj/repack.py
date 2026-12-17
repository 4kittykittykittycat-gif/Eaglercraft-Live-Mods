#!/usr/bin/env python3
"""repack.py JAR PATCHDIR: replace classes in JAR with those under PATCHDIR and drop the jar signature."""
import os, sys, zipfile
jar, patch = sys.argv[1], sys.argv[2]
repl = {}
for root, _, files in os.walk(patch):
    for f in files:
        if f.endswith(".class"):
            p = os.path.join(root, f); repl[os.path.relpath(p, patch).replace(os.sep, "/")] = open(p, "rb").read()
src = zipfile.ZipFile(jar); tmp = jar + ".tmp"
with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as out:
    for e in src.infolist():
        n = e.filename
        if n.startswith("META-INF/") and n.rsplit(".", 1)[-1].upper() in ("SF", "RSA", "DSA", "EC"):
            continue
        data = src.read(n)
        if n == "META-INF/MANIFEST.MF":  # keep the main section only (per-entry digests removed)
            data = data.replace(b"\r\n", b"\n").split(b"\n\n", 1)[0] + b"\n\n"
        out.writestr(n, repl.pop(n, data))
    for n, data in repl.items():
        out.writestr(n, data)
os.replace(tmp, jar)
print(f"   repacked {os.path.basename(jar)} unsigned with {len([1 for _ in os.walk(patch)])} dirs of patches")
