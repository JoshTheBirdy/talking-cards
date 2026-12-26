(globalThis as any).window = globalThis;
// Just enough of Obsidian for the index and store to run in Node against a real folder (read-only).
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
export class Events {
  h = new Map<string, Function[]>();
  on(n: string, f: Function) { this.h.set(n, [...(this.h.get(n) ?? []), f]); return { n, f }; }
  offref(r: { n: string; f: Function }) { this.h.set(r.n, (this.h.get(r.n) ?? []).filter((x) => x !== r.f)); }
  trigger(n: string, ...a: unknown[]) { for (const f of this.h.get(n) ?? []) f(...a); }
}
export class TFile {
  stat: { mtime: number; size: number; ctime: number };
  constructor(public path: string, st: { mtimeMs: number; size: number }) { this.stat = { mtime: st.mtimeMs, ctime: 0, size: st.size }; }
  get name() { return this.path.split("/").pop()!; }
  get basename() { return this.name.replace(/\.[^.]+$/, ""); }
  get extension() { return this.name.split(".").pop()!; }
  get parent() { const i = this.path.lastIndexOf("/"); return { path: i < 0 ? "/" : this.path.slice(0, i) }; }
}
export const Platform = {};
export const normalizePath = (p: string) => p.replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
export const reads = { n: 0 };
export function makeApp(root: string) {
  const files: TFile[] = [];
  const walk = (d: string, rel: string) => {
    for (const f of readdirSync(d)) {
      if (f.startsWith(".")) continue;
      const p = join(d, f), r = rel ? `${rel}/${f}` : f, st = statSync(p);
      if (st.isDirectory()) walk(p, r);
      else files.push(new TFile(r, st));
    }
  };
  walk(root, "");
  const text = (f: TFile) => readFileSync(join(root, f.path), "utf8");
  const fm = (f: TFile) => {
    const m = /^---\n([\s\S]*?)\n---/.exec(f.extension === "md" ? text(f).slice(0, 4000) : "");
    const o: Record<string, unknown> = {};
    for (const l of m?.[1].split("\n") ?? []) { const kv = /^([\w-]+):\s*(.*)$/.exec(l); if (kv) o[kv[1]] = kv[2] === "false" ? false : kv[2]; }
    return m ? { frontmatter: o } : {};
  };
  const cache = new Map(files.filter((f) => f.extension === "md").map((f) => [f.path, fm(f)]));
  const ls = new Map<string, unknown>([["talking-cards-device", "bench"]]);
  const no = () => { throw new Error("bench is read-only"); };
  return {
    vault: { configDir: ".obsidian", getFiles: () => files, getMarkdownFiles: () => files.filter((f) => f.extension === "md"), getAbstractFileByPath: (p: string) => files.find((f) => f.path === p) ?? null,
      read: async (f: TFile) => (reads.n++, text(f)), cachedRead: async (f: TFile) => (reads.n++, text(f)), process: no, create: no, createFolder: no },
    metadataCache: { getFileCache: (f: TFile) => cache.get(f.path) ?? null },
    fileManager: { trashFile: no },
    loadLocalStorage: (k: string) => ls.get(k) ?? null, saveLocalStorage: (k: string, v: unknown) => ls.set(k, v),
  };
}
