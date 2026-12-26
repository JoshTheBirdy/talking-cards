// The card index against a fake vault: saved cards must never change what a scan finds.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import esbuild from "esbuild";

const here = import.meta.dirname;
const out = await esbuild.build({
  stdin: { contents: `export * from "../src/index.ts"; export { TFile } from "./bench/obsidian-stub.ts";`, resolveDir: here, loader: "ts" },
  bundle: true, write: false, format: "esm", platform: "node", target: "node22", alias: { obsidian: join(here, "bench/obsidian-stub.ts") },
});
const { CardIndex, TFile } = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].contents).toString("base64")}`);

type Note = { text: string; mtime: number; fm?: Record<string, unknown> };

/** A vault whose reads finish in scrambled order, and a cache kept in memory. */
function setup(notes: Record<string, Note>) {
  const settings = { braceCloze: true, highlightCloze: false, codeBlockCards: true, ignore: [] as string[], dataFolder: "Data", writeIds: false, dedupe: true, dedupePrefer: "", trackEdits: true };
  const files = () => Object.entries(notes).map(([p, n]) => new TFile(p, { mtimeMs: n.mtime, size: n.text.length }));
  const env = { reads: 0, metadata: true, onRead: null as null | ((path: string) => void) };
  const app = {
    vault: {
      getMarkdownFiles: files,
      getAbstractFileByPath: (p: string) => files().find((f: { path: string }) => f.path === p) ?? null,
      cachedRead: async (f: { path: string }) => {
        env.reads++;
        const text = notes[f.path].text;
        env.onRead?.(f.path);
        await new Promise((r) => setTimeout(r, (env.reads * 7) % 5));
        return text;
      },
    },
    metadataCache: { getFileCache: (f: { path: string }) => (env.metadata ? { frontmatter: notes[f.path]?.fm } : null) },
  };
  const store = { version: "", notes: new Map<string, unknown>() };
  const cache = {
    load: async (v: string) => {
      if (store.version !== v) (store.version = v), store.notes.clear();
      return structuredClone(store.notes);
    },
    save: async (v: string, put: { path: string }[], remove: string[]) => {
      if (v !== store.version) return;
      for (const n of put) store.notes.set(n.path, structuredClone(n));
      for (const p of remove) store.notes.delete(p);
    },
  };
  /** A launch of the plugin: a new index over the same vault and cache. */
  const launch = async () => {
    env.reads = 0;
    const index = new CardIndex(app, () => settings, cache, "1");
    await index.build();
    await index.saveCache();
    return index;
  };
  return { settings, env, launch, notes, file: (p: string) => files().find((f: { path: string }) => f.path === p) };
}
const cards = (index: { copies(): { path: string; front: string }[] }) => index.copies().map((c) => `${c.path}: ${c.front}`);
const vault = () => ({
  "B.md": { text: "b1 ;; x\nb2 ;; y", mtime: 1 },
  "A.md": { text: "a1 ;; x", mtime: 1 },
  "Plain.md": { text: "nothing here", mtime: 1 },
  "Off.md": { text: "off ;; x", mtime: 1, fm: { cards: false } },
  "C.md": { text: "a1 ;; x", mtime: 1, fm: { deck: "Moved", "tts-front": "es" } },
}) as Record<string, Note>;

test("a second launch reads nothing and finds the same cards in the same order", async () => {
  const v = setup(vault());
  const cold = await v.launch();
  assert.equal(v.env.reads, 5);
  assert.deepEqual(cards(cold), ["B.md: b1", "B.md: b2", "A.md: a1", "C.md: a1"]);
  const warm = await v.launch();
  assert.equal(v.env.reads, 0);
  assert.deepEqual(warm.copies(), cold.copies());
});

test("frontmatter applies even before Obsidian has loaded its metadata", async () => {
  const v = setup(vault());
  const cold = await v.launch();
  v.env.metadata = false;
  const warm = await v.launch();
  assert.deepEqual(warm.copies(), cold.copies());
  assert.equal(warm.notes.get("C.md").deck, "Moved");
  assert.equal(warm.notes.get("C.md").tts.front, "es");
});

test("only changed, new and deleted notes differ on the next launch", async () => {
  const v = setup(vault());
  await v.launch();
  v.notes["A.md"] = { text: "a1 ;; changed", mtime: 2 };
  v.notes["New.md"] = { text: "n ;; x", mtime: 2 };
  delete v.notes["B.md"];
  const next = await v.launch();
  assert.equal(v.env.reads, 2);
  assert.deepEqual(cards(next), ["A.md: a1", "C.md: a1", "New.md: n"]);
  assert.equal(next.copies()[0].back, "changed");
});

test("settings that change parsing, and un-ignoring a folder, don't use stale cards", async () => {
  const v = setup(vault());
  v.settings.ignore = ["B.md"];
  await v.launch();
  v.settings.ignore = [];
  assert.equal(cards(await v.launch()).length, 4);
  v.settings.writeIds = true; // IDs now come from the note, not the text
  const ids = await v.launch();
  assert.equal(v.env.reads, 5);
  assert.ok(ids.copies().every((c: { blockId: string }) => c.blockId.startsWith("~")));
});

test("a note that changes during the scan ends up current, and isn't saved stale", async () => {
  const v = setup(vault());
  const index = new CardIndex((await v.launch()).app, () => v.settings, null, "1");
  v.env.onRead = (p) => {
    if (p !== "A.md" || v.notes["A.md"].mtime === 2) return;
    v.notes["A.md"] = { text: "late ;; x", mtime: 2 };
    void index.update(v.file("A.md"));
    delete v.notes["B.md"];
    index.remove("B.md");
  };
  await index.build();
  assert.deepEqual(cards(index), ["A.md: late", "C.md: a1"]);
});

test("overlapping rebuilds: the newest settings win", async () => {
  const v = setup({ "A.md": { text: "x {{gap}}\nq ;; a", mtime: 1 } });
  const index = await v.launch();
  v.settings.braceCloze = false;
  const first = index.build();
  v.settings.braceCloze = true;
  await Promise.all([first, index.build()]);
  await index.saveCache();
  assert.equal(index.copies().length, 2);
  assert.equal((await v.launch()).copies().length, 2);
});

test("typing around cards doesn't announce a change; editing a card does", async () => {
  const v = setup(vault());
  const index = await v.launch();
  const seen: string[] = [];
  index.on("changed", () => seen.push("changed"));
  index.on("edited", (p: string) => seen.push(`edited ${p}`));
  v.notes["A.md"] = { text: "Some prose.\n\na1 ;; x", mtime: 2 };
  await index.update(v.file("A.md"));
  assert.deepEqual(seen, []);
  assert.equal(index.notes.get("A.md").blocks[0].firstLine, 2);
  v.notes["A.md"] = { text: "a1 ;; edited", mtime: 3 };
  await index.update(v.file("A.md"));
  assert.deepEqual(seen, ["changed", "edited A.md"]);
});

test("one unreadable note doesn't stop the scan or later updates", async (t) => {
  t.mock.method(console, "warn", () => {});
  const v = setup(vault());
  v.env.onRead = (p) => {
    if (p === "A.md") throw new Error("gone");
  };
  const index = await v.launch();
  assert.equal(index.ready, true);
  assert.deepEqual(cards(index), ["B.md: b1", "B.md: b2", "C.md: a1"]);
  v.env.onRead = null;
  await index.update(v.file("A.md"));
  assert.equal(index.copies().length, 4);
  assert.equal(cards(await v.launch()).length, 4);
});

test("a build replaced by a newer one only resolves once the cards are there", async () => {
  const v = setup(vault());
  const index = await v.launch();
  const fresh = new CardIndex(index.app, () => v.settings, null, "1");
  const first = fresh.build();
  void fresh.build();
  await first;
  assert.equal(fresh.ready, true);
  assert.equal(fresh.copies().length, 4);
});
