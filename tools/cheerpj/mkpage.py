#!/usr/bin/env python3
"""mkpage.py ARGS.txt MC_DIR WEB_DIR TEMPLATE -> WEB_DIR/index.html running the captured launch under CheerpJ."""
import json, os, sys

args = open(sys.argv[1]).read().split("\n")
args = [a for a in args if a != ""]
mc, web, tpl = os.path.abspath(sys.argv[2]), os.path.abspath(sys.argv[3]), sys.argv[4]


def remap(s):  # files served from WEB_DIR appear under /app/ inside CheerpJ
    return s.replace(web, "/app")


props, cp, main, game, i = [], None, None, [], 0
while i < len(args):
    a = args[i]
    if main is None:
        if a in ("-cp", "-classpath", "--class-path"):
            cp = remap(args[i + 1]); i += 2; continue
        if a.startswith("-D"):
            props.append(remap(a[2:]))
        elif a.startswith("--") and "=" not in a:  # two-token JVM options: --add-opens X, --add-exports X ...
            i += 2; continue
        elif not a.startswith("-"):
            main = a
        i += 1; continue
    game.append(a); i += 1

# game dir must be writable: /files/ is CheerpJ's persistent writable filesystem
out, j = [], 0
while j < len(game):
    if game[j] == "--gameDir":
        out += ["--gameDir", "/files/mc"]; j += 2; continue
    out.append(remap(game[j])); j += 1
mods = sorted(f for f in os.listdir(os.path.join(mc, "mods")) if f.endswith(".jar"))
props.append("fabric.addMods=" + ":".join("/app/mc/mods/" + m for m in mods))
props = [p for p in props if not p.startswith("log4j.configurationFile")]
open(os.path.join(web, "log4j2-cj.xml"), "w").write("""<?xml version="1.0" encoding="UTF-8"?>
<Configuration status="WARN"><Appenders><Console name="c" target="SYSTEM_OUT"><PatternLayout pattern="[%d{HH:mm:ss}] [%t/%level] %logger{1}: %msg%n"/></Console></Appenders>
<Loggers><Root level="info"><AppenderRef ref="c"/></Root></Loggers></Configuration>
""")
props += ["log4j.configurationFile=/app/log4j2-cj.xml", "log4j2.enableThreadlocals=false", "log4j2.enableDirectEncoders=false",
          "log4j2.garbagefreeThreadContextMap=false", "log4j2.formatMsgNoLookups=true", "fabric.log.level=debug"]
props = [p for p in props if not p.startswith("java.io.tmpdir")] + ["java.io.tmpdir=/files/tmp"]

cp = ":".join(e for e in cp.split(":") if "/log4j-core-" not in e)  # log4j-api falls back to SimpleLogger
cp = "/app/wrap.jar:" + cp
main = "Wrap"
page = open(tpl).read()
for k, v in {"__PROPS__": props, "__MAIN__": main, "__CP__": cp, "__ARGS__": out}.items():
    page = page.replace(k, json.dumps(v))
open(os.path.join(web, "index.html"), "w").write(page)
print(f"   main={main} classpath entries={cp.count(':') + 1 if cp else 0} props={len(props)} game args={len(out)} mods={mods}")
