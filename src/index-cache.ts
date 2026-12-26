import type { CardBlock } from "./parser.ts";

/** The frontmatter that matters for cards. */
export interface NoteFront {
  /** `cards: false`: not a source of cards. */
  skip?: boolean;
  deck?: string;
  ttsFront?: string;
  ttsBack?: string;
}

/** What a note held when it was last parsed. Notes without cards are saved too, so they aren't re-read. */
export interface SavedNote {
  path: string;
  /** File time and size from before it was read; a match means the note hasn't changed. */
  mtime: number;
  size: number;
  blocks: CardBlock[];
  /** Kept because Obsidian may still be loading its own metadata when the cards are needed. */
  front: NoteFront;
}

const STORE = "notes";
/** Notes per transaction when saving, so writing a big vault's cards never freezes the UI. */
const CHUNK = 40;
/** iOS sometimes never answers the first IndexedDB request; then start without the cache. */
const OPEN_TIMEOUT = 3000;

/**
 * Parsed cards kept between launches, so startup only reads notes that changed. Per device and
 * vault, in IndexedDB: nothing lands in the vault or syncs. Purely an optimisation: every failure
 * means "nothing saved", and the vault is scanned as if for the first time.
 */
export class IndexCache {
  private db: Promise<IDBDatabase | null> | null = null;

  constructor(private name: string) {}

  private open(): Promise<IDBDatabase | null> {
    this.db ??= new Promise<IDBDatabase | null>((resolve) => {
      window.setTimeout(() => resolve(null), OPEN_TIMEOUT);
      const req = indexedDB.open(this.name, 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore(STORE, { keyPath: "path" });
        req.result.createObjectStore("meta");
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    }).catch(() => null);
    return this.db;
  }

  private async tx<T>(stores: string[], mode: IDBTransactionMode, fn: (t: IDBTransaction) => IDBRequest<T> | void): Promise<T | undefined> {
    const db = await this.open();
    if (!db) return undefined;
    return new Promise((resolve) => {
      try {
        const t = db.transaction(stores, mode);
        const req = fn(t);
        t.oncomplete = () => resolve(req ? req.result : undefined);
        t.onerror = t.onabort = () => resolve(undefined);
      } catch {
        resolve(undefined);
      }
    });
  }

  /** `version`: anything that changes how notes are parsed. A different one discards what's saved. */
  async load(version: string): Promise<Map<string, SavedNote>> {
    const saved = await this.tx<string>(["meta"], "readonly", (t) => t.objectStore("meta").get("version") as IDBRequest<string>);
    if (saved !== version) {
      await this.tx([STORE, "meta"], "readwrite", (t) => {
        t.objectStore(STORE).clear();
        t.objectStore("meta").put(version, "version");
      });
      return new Map();
    }
    const all = await this.tx<SavedNote[]>([STORE], "readonly", (t) => t.objectStore(STORE).getAll() as IDBRequest<SavedNote[]>);
    return new Map((all ?? []).map((n) => [n.path, n]));
  }

  /** Saves and removes notes, but only while the saved version is still `version`. */
  async save(version: string, put: SavedNote[], remove: string[]) {
    for (let i = 0; i < Math.max(put.length, remove.length); i += CHUNK) {
      await this.tx([STORE, "meta"], "readwrite", (t) => {
        const check = t.objectStore("meta").get("version");
        check.onsuccess = () => {
          if (check.result !== version) return;
          const s = t.objectStore(STORE);
          for (const n of put.slice(i, i + CHUNK)) s.put(n);
          for (const p of remove.slice(i, i + CHUNK)) s.delete(p);
        };
      });
    }
  }

  close() {
    void this.db?.then((d) => d?.close());
    this.db = null;
  }
}
