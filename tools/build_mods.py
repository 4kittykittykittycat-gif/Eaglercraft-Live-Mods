#!/usr/bin/env python3
"""Builds the jars in mods/ (our own test mods) against a given Minecraft classpath.

  python3 tools/build_mods.py <minecraft classpath> <out dir> [--release N]

CI passes the official 26.2 client jar, so descriptors match the real game exactly. Local tests pass
test/fixtures/java/stubs-real (stand-ins with the same names). Mixin/Fabric annotations come from the
fixture stubs (our own stand-ins); nothing from Minecraft is packaged into the jars.
"""
import pathlib
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
FIXED_TIME = (2026, 1, 1, 0, 0, 0)


def main() -> None:
    args = sys.argv[1:]
    release = "21"
    if "--release" in args:
        i = args.index("--release")
        release = args[i + 1]
        del args[i : i + 2]
    mc_cp, out = args[0], pathlib.Path(args[1])
    out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        tmp = pathlib.Path(tmp)
        # Our Fabric/Mixin stand-ins (never the net/minecraft ones: the real classes win). They are only
        # type-checked when a mod uses them (-sourcepath, -implicit:none): nothing of them is packaged,
        # and a stand-in a mod doesn't use can't break the build.
        stubs = tmp / "stubsrc"
        base = ROOT / "test/fixtures/java/stubs"
        for p in sorted(base.rglob("*.java")):
            if "net/minecraft" in p.as_posix():
                continue
            dest = stubs / p.relative_to(base)
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(p, dest)
        for mod in sorted(p for p in (ROOT / "mods").iterdir() if (p / "src").is_dir()):
            src = mod / "src"
            classes = tmp / mod.name
            files = sorted(str(p) for p in src.rglob("*.java"))
            r = subprocess.run(["javac", "--release", release, "-nowarn", "-proc:none", "-implicit:none", "-cp", mc_cp, "-sourcepath", str(stubs), "-d", str(classes), *files], capture_output=True, text=True)
            if r.returncode != 0:
                print(f"build_mods: {mod.name} FAILED to compile:\n{r.stdout}{r.stderr}")
                continue
            jar = out / f"{mod.name}.jar"
            with zipfile.ZipFile(jar, "w", zipfile.ZIP_DEFLATED) as z:
                entries = {p.relative_to(classes).as_posix(): p for p in classes.rglob("*") if p.is_file()}
                entries.update({p.relative_to(src).as_posix(): p for p in src.rglob("*") if p.is_file() and p.suffix != ".java"})
                for name in sorted(entries):
                    z.writestr(zipfile.ZipInfo(name, FIXED_TIME), entries[name].read_bytes())
            print(f"build_mods: {jar} ({jar.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
