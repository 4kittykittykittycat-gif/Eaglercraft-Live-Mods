/**
 * The integrated server's worker bundle (dist/modlab-worker.js; TASKS-90 D2). The worker bootstrap
 * loads it, with modlab-config-server.js (the server module's hook table and bridge), when the server
 * module's generated Install first calls modlab.gameReady(). The same saved mods then load into the
 * server's own module: "main" entrypoints and the mixins into classes the server runs.
 */
import { installModlab, type PageConfig } from "./page.ts";

const cfg = (globalThis as { modlabConfig?: PageConfig }).modlabConfig;
if (cfg) installModlab({ ...cfg, side: "server", ui: false });
else console.warn("[modlab] modlab-config-server.js was not loaded; server mods are off");
