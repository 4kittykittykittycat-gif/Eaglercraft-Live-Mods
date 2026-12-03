#!/usr/bin/env python3
"""Builds the test jars in test/fixtures/jars from test/fixtures/java using javac.

Run:  python3 test/build_fixtures.py   (needs a JDK with javac; tested with javac 21)
The built jars are committed, so `npm test` does not need a JDK.
"""
import io
import json
import pathlib
import shutil
import subprocess
import tempfile
import warnings
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent / "fixtures"
SRC = ROOT / "java"
OUT = ROOT / "jars"
FIXED_TIME = (2026, 1, 1, 0, 0, 0)  # deterministic zip timestamps


def javac(src_dir: pathlib.Path, out_dir: pathlib.Path, classpath: pathlib.Path | None = None) -> None:
    files = sorted(str(p) for p in src_dir.rglob("*.java"))
    cmd = ["javac", "--release", "21", "-nowarn", "-d", str(out_dir)]
    if classpath:
        cmd += ["-cp", str(classpath)]
    subprocess.run(cmd + files, check=True)


def zip_bytes(entries: dict[str, bytes], method=zipfile.ZIP_DEFLATED) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", method) as z:
        for name in sorted(entries):
            info = zipfile.ZipInfo(name, FIXED_TIME)
            info.compress_type = method
            z.writestr(info, entries[name], compresslevel=9 if method == zipfile.ZIP_DEFLATED else None)
    return buf.getvalue()


def collect(dirs: list[pathlib.Path], skip_java=True) -> dict[str, bytes]:
    out: dict[str, bytes] = {}
    for d in dirs:
        for p in sorted(d.rglob("*")):
            if p.is_file() and not (skip_java and p.suffix == ".java"):
                out[p.relative_to(d).as_posix()] = p.read_bytes()
    return out


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        tmp = pathlib.Path(tmp)
        stubs = tmp / "stubs"
        javac(SRC / "stubs", stubs)
        jars: dict[str, bytes] = {}
        for mod in ["good", "advanced", "evil", "hud", "cancel", "loop", "throwing", "flood", "escape", "duck", "constant", "expr", "arg", "redirect", "wrap", "args", "condition", "invoke", "method", "overwrite", "badwrap", "redirect2", "fabric", "assets", "loader", "deplib", "tooltip", "apilib", "apiuser", "optuser", "commonsmod"]:
            classes = tmp / mod
            javac(SRC / mod, classes, stubs)
            entries = collect([classes, SRC / mod])
            if mod == "evil":
                entries["natives/linux/libevil.so"] = b"\x7fELF not really"
            jars[mod] = zip_bytes(entries)

        # Conformance: compiled once, run on the real JVM for the reference output.
        conf_cls = tmp / "conformance"
        javac(ROOT / "conformance" / "conf", conf_cls)
        runner = tmp / "runner"
        javac(ROOT / "conformance" / "runner", runner, conf_cls)
        # The JVM runner rides along in the jar so the hook-generator tests can re-run it on rewritten classes.
        jars["conformance"] = zip_bytes(collect([conf_cls, runner]))
        ref = subprocess.run(["java", "-cp", f"{conf_cls}{':'}{runner}", "ConfMain"], check=True, capture_output=True, text=True)
        (ROOT / "conformance" / "expected.txt").write_text(ref.stdout)
        print(f"conformance expected: {len(ref.stdout.splitlines())} results from {subprocess.run(['java', '-version'], capture_output=True, text=True).stderr.splitlines()[-3]}")

        # Not Fabric: a Forge-style jar.
        jars["forge"] = zip_bytes({"META-INF/mods.toml": b'modLoader="javafml"\n', "a/B.txt": b"x"})

        # Wrong Minecraft version: the good mod re-labelled for 1.21.11.
        with zipfile.ZipFile(io.BytesIO(jars["good"])) as z:
            good = {n: z.read(n) for n in z.namelist()}
        meta = json.loads(good["fabric.mod.json"])
        meta["id"], meta["depends"]["minecraft"] = "oldmod", "1.21.11"
        good["fabric.mod.json"] = json.dumps(meta).encode()
        jars["oldmc"] = zip_bytes(good)

        # Jar-in-jar: outer mod that bundles the good mod (the nested jar is itself a full mod).
        jars["outer"] = zip_bytes({
            "fabric.mod.json": json.dumps({
                "schemaVersion": 1, "id": "outermod", "version": "1.0.0", "environment": "client",
                "jars": [{"file": "META-INF/jars/good.jar"}],
                "depends": {"minecraft": "~26.2", "goodmod": "*"},
            }).encode(),
            "META-INF/jars/good.jar": jars["good"],
        })

        # Zip bomb: 8 MiB of zeros compresses ~1000:1 (under the 32 MiB entry cap, over the 100:1 ratio cap).
        jars["bomb"] = zip_bytes({
            "fabric.mod.json": json.dumps({"schemaVersion": 1, "id": "bomb", "version": "1", "depends": {"minecraft": "*"}}).encode(),
            "a/Bomb.class": b"\0" * (8 * 1024 * 1024),
        })

        # Path traversal entry name.
        jars["traversal"] = zip_bytes({"fabric.mod.json": b"{}", "../../escape.txt": b"x"})

        # Duplicate entry names (Python warns but writes both).
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            for body in (b'{"id":"a","version":"1"}', b'{"id":"b","version":"1"}'):
                info = zipfile.ZipInfo("fabric.mod.json", FIXED_TIME)
                with warnings.catch_warnings():
                    warnings.simplefilter("ignore")
                    z.writestr(info, body)
        jars["dupe"] = buf.getvalue()

        for name, data in jars.items():
            (OUT / f"{name}.jar").write_bytes(data)
            print(f"{name}.jar  {len(data):>8} bytes")


if __name__ == "__main__":
    main()
