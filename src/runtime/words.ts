/**
 * Plain words for players (the Mods screen, the launcher). Verdicts and reasons from the scanner and
 * the runtime are written for us: class names, hook positions, verdict codes. A player needs to know
 * whether the mod runs, what to do about it if anything, and nothing about bytecode. The technical
 * reason stays available as the details line.
 */

export interface PlayerWords {
  /** The status word(s) shown next to the mod: always text, never colour alone. */
  badge: string;
  /** One plain sentence, or "" when there is nothing to say. */
  summary: string;
}

const RULES: [RegExp, (m: RegExpExecArray) => string][] = [
  [/requires mod "fabric-language-kotlin"/, () => "Written in Kotlin, which live mods can't run yet."],
  [/requires mod "([^"]+)"[^(]*(\(it loads by itself once that mod is added\))?/, (m) => `Needs the mod "${m[1]}".${m[2] ? " Add it and this one starts by itself." : ""}`],
  // (technical names in parentheses stay in the details line)
  [/^turned off: (.*)$/, (m) => sentence(m[1].replace(/\s*\([^)]*[./][^)]*\)/g, ""))],
  [/starts operating-system processes|Runtime\.exec|ProcessBuilder/, () => "Blocked for safety: it starts programs on your computer."],
  [/^disabled after \d+ strikes/, () => "Stopped after repeated errors. The game kept running."],
  [/frame budget/, () => "Stopped: it slowed the game down too much."],
  [/calls \d+ game or library class\(es\) this build doesn't expose|is not exposed by this build/, () => "Uses parts of Minecraft that this version of Live Mods doesn't include yet."],
  [/is not in the base build|no hook for .* in this build|target method .* not/, () => "Changes a part of Minecraft that can't be changed live yet."],
  [/uses a part of Fabric API|Fabric Loader not provided/, () => "Needs a part of Fabric that live mods don't have yet."],
  [/language adapter|fabric-language-/, () => "Written in a language live mods can't run yet."],
  [/failed to load|locals capture|handler wants/, () => "Couldn't start: one of its changes doesn't fit this version of Minecraft."],
  [/^(no hooks used|bound to \d+ hook\(s\)|loaded.*)$/, () => ""],
];

function sentence(s: string): string {
  const t = s.trim();
  if (!t) return "";
  const first = t[0].toUpperCase() + t.slice(1);
  return /[.!?]$/.test(first) ? first : `${first}.`;
}

/** Badge and summary for one mod row. `status`: active | disabled | rejected | off | loading | builtin. */
export function playerWords(verdict: string, status: string, reason: string, partsOff = 0): PlayerWords {
  let summary = "";
  for (const [re, f] of RULES) {
    const m = re.exec(reason);
    if (m) {
      summary = f(m);
      break;
    }
  }
  // Unknown technical text: say what it means for the player, keep the text for the details line.
  if (!summary && reason && !RULES.some(([re]) => re.test(reason))) summary = status === "active" ? "" : "Couldn't start here.";
  switch (status) {
    case "builtin":
      return { badge: "Built in", summary: "" };
    case "loading":
      return { badge: "Loading...", summary: "" };
    case "off":
      return { badge: "Off", summary: "" };
    case "disabled":
      return { badge: "Stopped", summary: summary || "Stopped after errors. The game kept running." };
    case "rejected":
      return { badge: verdict === "NOT_SUPPORTED" ? "Blocked" : "Can't run here yet", summary: summary || "Can't run live in this version yet." };
    default:
      if (partsOff > 0)
        return { badge: `Running, ${partsOff} ${partsOff === 1 ? "part" : "parts"} off`, summary: `Running. ${partsOff === 1 ? "One feature uses" : `${partsOff} features use`} parts of Minecraft this version doesn't include yet, so ${partsOff === 1 ? "it is" : "those are"} switched off; everything else works.` };
      if (verdict === "WORKS_WITH_LIMITS") return { badge: "Running, with limits", summary: summary || "Running. A few of its features may not work here." };
      return { badge: "Running", summary };
  }
}
