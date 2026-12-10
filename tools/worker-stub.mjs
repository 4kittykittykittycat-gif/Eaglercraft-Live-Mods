// The first lines of the integrated server's worker-bootstrap.js when the build wove the server module
// (server mixins, TASKS-90 D2; added by web-inject.mjs). In every worker it takes the instantiated module's
// woven exports (lmw_*: the runtime loads after the module is up), and sets modlab.gameReady so that the
// first call from the server module's generated Install loads modlab-config-server.js and
// modlab-worker.js; installModlab then finds the game's functions already registered and starts. The
// mesh workers' modules have no hooks and never call it, so nothing more loads there.
export function workerStub() {
  const take = [
    "var W = self.WebAssembly, ex = (self.__lmWovenExports = self.__lmWovenExports || {});",
    "function take(r) { var i = W && r instanceof W.Instance ? r : r && r.instance; if (W && i instanceof W.Instance) for (var k in i.exports) if (k.indexOf('lmw_') === 0 && typeof i.exports[k] === 'function') ex[k] = i.exports[k]; return r; }",
    "if (W && !W.__lmWoven) { W.__lmWoven = true;",
    "  var i0 = W.instantiate.bind(W); W.instantiate = function () { return i0.apply(null, arguments).then(take); };",
    "  if (W.instantiateStreaming) { var s0 = W.instantiateStreaming.bind(W); W.instantiateStreaming = function () { return s0.apply(null, arguments).then(take); }; }",
    "  if (typeof Proxy === 'function') W.Instance = new Proxy(W.Instance, { construct: function (t, a, nt) { return take(Reflect.construct(t, a, nt)); } });",
    "}",
  ].join(" ");
  const ready = [
    "var m = self.modlab || (self.modlab = {});",
    "if (typeof m.gameReady !== 'function') m.gameReady = function () {",
    "  m.gameReady = function () {};",
    "  try { importScripts('modlab-config-server.js', 'modlab-worker.js'); }",
    "  catch (e) { console.warn('[modlab] the server mods runtime did not load: ' + (e && e.message)); }",
    "};",
  ].join(" ");
  return `/* modlab-worker */ (function () { ${take} ${ready} })();\n`;
}
