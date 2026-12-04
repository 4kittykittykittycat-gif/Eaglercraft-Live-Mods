/**
 * Messages between the launcher origin and the game origin (docs/SANDBOX.md §2): a fixed list of
 * types, plain data only, size caps, and the sender's origin checked against one configured value.
 * Anything else is dropped. The game origin never asks the launcher for anything but the jar list.
 *
 * launcher -> game:  { type: "lm-jars", jars: [{ name, bytes }] }   (bytes: a transferred ArrayBuffer)
 *                    { type: "lm-enable", id, on }
 * game -> launcher:  { type: "lm-ready" }
 *                    { type: "lm-state", mods: [{ id, status, verdict, strikes }] }
 */

export const MAX_JAR_BYTES = 64 * 1024 * 1024;
export const MAX_JARS = 200;
const MAX_NAME = 200;
const MAX_ID = 64;

export interface JarsMessage {
  type: "lm-jars";
  jars: { name: string; bytes: ArrayBuffer }[];
}
export interface EnableMessage {
  type: "lm-enable";
  id: string;
  on: boolean;
}
export type LauncherMessage = JarsMessage | EnableMessage;

export interface StateMessage {
  type: "lm-state";
  mods: { id: string; status: string; verdict: string; strikes: number }[];
}
export type GameMessage = { type: "lm-ready" } | StateMessage;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const goodName = (s: unknown): s is string => typeof s === "string" && s.length > 0 && s.length <= MAX_NAME && !/[\u0000-\u001f/\\]/.test(s);
const goodId = (s: unknown): s is string => typeof s === "string" && /^[a-z0-9_.-]{1,64}$/.test(s) && s.length <= MAX_ID;

/**
 * A message the game origin accepts from the launcher, or null (dropped). `origin` is the event's
 * origin; `launcherOrigin` the one configured value (never "*").
 */
export function launcherMessage(data: unknown, origin: string, launcherOrigin: string): LauncherMessage | null {
  if (!launcherOrigin || launcherOrigin === "*" || origin !== launcherOrigin) return null;
  if (!isObj(data)) return null;
  if (data.type === "lm-jars") {
    const jars = data.jars;
    if (!Array.isArray(jars) || jars.length > MAX_JARS) return null;
    const out: JarsMessage["jars"] = [];
    for (const j of jars) {
      if (!isObj(j) || !goodName(j.name) || !(j.bytes instanceof ArrayBuffer)) return null;
      if (j.bytes.byteLength === 0 || j.bytes.byteLength > MAX_JAR_BYTES) return null;
      out.push({ name: j.name, bytes: j.bytes });
    }
    return { type: "lm-jars", jars: out };
  }
  if (data.type === "lm-enable") {
    if (!goodId(data.id) || typeof data.on !== "boolean") return null;
    return { type: "lm-enable", id: data.id, on: data.on };
  }
  return null;
}

/** What the game tells the launcher about its mods: only these fields, strings capped. */
export function stateMessage(mods: { id: string; status: string; verdict: string; strikes: number }[]): StateMessage {
  return { type: "lm-state", mods: mods.slice(0, MAX_JARS).map((m) => ({ id: String(m.id).slice(0, MAX_ID), status: String(m.status).slice(0, 32), verdict: String(m.verdict).slice(0, 32), strikes: Number(m.strikes) | 0 })) };
}
