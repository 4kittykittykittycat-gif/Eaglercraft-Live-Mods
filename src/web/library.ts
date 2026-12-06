/**
 * Saved mods: jars the player imported, kept in this browser (IndexedDB), with an on/off flag.
 * Nothing is uploaded. Falls back to memory where IndexedDB is missing (tests, private modes).
 */
import { sha256Hex } from "../sha256.ts";

export interface SavedMod {
  key: string; // SHA-256 of the jar
  fileName: string;
  enabled: boolean;
  addedAt: number;
  // From the last load (so disabled mods still show a name and verdict).
  id?: string;
  name?: string;
  version?: string;
  description?: string;
  authors?: string;
  /** Base64 PNG from the jar's fabric.mod.json icon (the Mods screen). */
  icon?: string;
  verdict?: string;
  reason?: string;
}

interface Stored extends SavedMod {
  bytes: Uint8Array;
}

const DB = "livemods", STORE = "jars", FILES = "files";

export class ModLibrary {
  private mem = new Map<string, Stored>();
  private memFiles = new Map<string, Uint8Array>();
  private db: Promise<IDBDatabase | null>;

  constructor(useIndexedDb = typeof indexedDB !== "undefined") {
    this.db = useIndexedDb ? open().catch(() => null) : Promise.resolve(null);
  }

  async list(): Promise<SavedMod[]> {
    const all = await this.all();
    return all.map(({ bytes: _b, ...m }) => m).sort((a, b) => a.addedAt - b.addedAt);
  }

  async bytes(key: string): Promise<Uint8Array | null> {
    return (await this.get(key))?.bytes ?? null;
  }

  /** Adds a jar (or returns the existing entry with the same bytes). New jars start enabled. */
  async add(bytes: Uint8Array, fileName: string): Promise<SavedMod> {
    const key = await sha256Hex(bytes);
    const existing = await this.get(key);
    if (existing) return strip(existing);
    const rec: Stored = { key, fileName, enabled: true, addedAt: Date.now(), bytes };
    await this.put(rec);
    return strip(rec);
  }

  async update(key: string, patch: Partial<SavedMod>): Promise<void> {
    const rec = await this.get(key);
    if (rec) await this.put({ ...rec, ...patch, key, bytes: rec.bytes });
  }

  async remove(key: string): Promise<void> {
    this.mem.delete(key);
    const db = await this.db;
    if (db) await req(db.transaction(STORE, "readwrite").objectStore(STORE).delete(key));
  }

  // Mod storage (config files mods write; see runtime/vfs.ts): path -> bytes, on this device only.

  async files(): Promise<Map<string, Uint8Array>> {
    const db = await this.db;
    if (!db) return new Map(this.memFiles);
    const rows = (await req(db.transaction(FILES, "readonly").objectStore(FILES).getAll())) as { path: string; data: Uint8Array }[];
    return new Map(rows.map((r) => [r.path, r.data]));
  }

  async saveFile(path: string, data: Uint8Array | null): Promise<void> {
    const db = await this.db;
    if (!db) {
      if (data) this.memFiles.set(path, data);
      else this.memFiles.delete(path);
      return;
    }
    const st = db.transaction(FILES, "readwrite").objectStore(FILES);
    if (data) await req(st.put({ path, data }));
    else await req(st.delete(path));
  }

  private async all(): Promise<Stored[]> {
    const db = await this.db;
    if (!db) return [...this.mem.values()];
    return (await req(db.transaction(STORE, "readonly").objectStore(STORE).getAll())) as Stored[];
  }

  private async get(key: string): Promise<Stored | null> {
    const db = await this.db;
    if (!db) return this.mem.get(key) ?? null;
    return ((await req(db.transaction(STORE, "readonly").objectStore(STORE).get(key))) as Stored | undefined) ?? null;
  }

  private async put(rec: Stored): Promise<void> {
    const db = await this.db;
    if (!db) {
      this.mem.set(rec.key, rec);
      return;
    }
    await req(db.transaction(STORE, "readwrite").objectStore(STORE).put(rec));
  }
}

const strip = ({ bytes: _b, ...m }: Stored): SavedMod => m;

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 2);
    r.onupgradeneeded = () => {
      if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE, { keyPath: "key" });
      if (!r.result.objectStoreNames.contains(FILES)) r.result.createObjectStore(FILES, { keyPath: "path" });
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
