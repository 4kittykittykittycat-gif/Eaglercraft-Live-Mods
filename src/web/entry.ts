/** Browser bundle entry (dist/modlab-page.js). Expects globalThis.modlabConfig from modlab-config.js. */
import { installModlab, type PageConfig } from "./page.ts";

const cfg = (globalThis as { modlabConfig?: PageConfig }).modlabConfig;
if (cfg) installModlab(cfg);
else console.warn("[modlab] modlab-config.js was not loaded; live mods are off");
