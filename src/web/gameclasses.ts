/**
 * The game's compiled classes, from game-classes.bin (tools/real/pack-classes.mjs), read lazily:
 * the index once, then one class at a time, inflated on first use and kept. Live weaving
 * (docs/PLAN-90-7DAYS.md §1) applies mods' mixins to these methods' bytecode.
 */
export interface GameClasses {
  /** Class names in the bundle ("net/minecraft/client/Minecraft"). */
  names(): string[];
  has(name: string): boolean;
  /** The class file bytes, or null when the bundle doesn't hold that class. */
  get(name: string): Promise<Uint8Array | null>;
}

type Inflate = (bytes: Uint8Array) => Promise<Uint8Array>;

/** Browser inflate (DecompressionStream "deflate-raw"); Node passes its own for tests. */
export const browserInflate: Inflate = async (bytes) => {
  const ds = new DecompressionStream("deflate-raw");
  const out = new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(ds));
  return new Uint8Array(await out.arrayBuffer());
};

export function openGameClasses(bundle: Uint8Array, inflate: Inflate = browserInflate): GameClasses {
  const dv = new DataView(bundle.buffer, bundle.byteOffset, bundle.byteLength);
  const magic = String.fromCharCode(bundle[0], bundle[1], bundle[2], bundle[3]);
  if (magic !== "LMCB" || dv.getUint32(4, true) !== 1) throw new Error("game-classes.bin: not a class bundle (version 1)");
  const idxLen = dv.getUint32(8, true);
  const index = (JSON.parse(new TextDecoder().decode(bundle.subarray(12, 12 + idxLen))) as { classes: Record<string, [number, number, number]> }).classes;
  const data = 12 + idxLen;
  const cache = new Map<string, Promise<Uint8Array>>();
  return {
    names: () => Object.keys(index),
    has: (name) => Object.prototype.hasOwnProperty.call(index, name),
    get(name) {
      const e = index[name];
      if (!e) return Promise.resolve(null);
      let p = cache.get(name);
      if (!p) {
        p = inflate(bundle.subarray(data + e[0], data + e[0] + e[1])).then((b) => {
          if (b.length !== e[2]) throw new Error(`game-classes.bin: ${name} inflated to ${b.length} bytes, expected ${e[2]}`);
          return b;
        });
        cache.set(name, p);
      }
      return p;
    },
  };
}
