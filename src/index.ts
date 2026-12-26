import { Events, TFile, type App } from "obsidian";
import { parseNote, expandBlock, assignTextIds, type Card, type CardBlock, type ParseOptions } from "./parser.ts";
import { cardsInScope, inScope, type Scope } from "./scope.ts";
import type { IndexCache, NoteFront, SavedNote } from "./index-cache.ts";
import { isLogFileName } from "./logfile.ts";
import { ACTIVITY_FILE, activeKeys, isActive, type Rules } from "./activity.ts";

export interface NoteCards {
  path: string;
  deck: string;
  blocks: CardBlock[];
  cards: IndexedCard[];
  /** Frontmatter `tts-front` / `tts-back`: a language ("es", "en-GB") or a voice ("piper:…"). */
  tts: { front?: string; back?: string };
}

export interface IndexSettings extends ParseOptions {
  /** Folder prefixes or path substrings to skip, one per entry. */
  ignore: string[];
  dataFolder: string;
  /** Write `^tc-` IDs into notes. Off: cards are identified by their text and notes are never changed. */
  writeIds: boolean;
  /** The same question + answer in several notes is one card (one history), shown once per review. */
  dedupe: boolean;
  /** With dedupe: when a review holds several copies, show the context of a note whose name contains this. */
  dedupePrefer: string;
  /** Editing a card's text keeps its history (matched by similarity; see links.ts). */
  trackEdits: boolean;
}

export type IndexedCard = Card & { path: string; deck: string };

/** Notes read at once during a scan. Phones answer file reads slowly, one by one. */
const READERS = 16;
/** Longest stretch of work before letting the UI breathe, ms. */
const SLICE = 12;
const CACHE_SAVE_DELAY = 5000;

/** Keeps every note's cards in memory and up to date as files change. Emits "changed". */
export class CardIndex extends Events {
  notes = new Map<string, NoteCards>();
  ready = false;
  /** Every copy of every card, duplicates included. */
  private cache: IndexedCard[] | null = null;
  /** cardsIn() results, per scope. Cleared with `cache`. */
  private scoped = new Map<string, IndexedCard[]>();
  /** Folders and notes switched off for studying (activity.ts). */
  private rules: Rules = new Map();
  private active: Set<string> | null = null;

  private tree: DeckNode | null = null;
  /** Bumped by each build, so an older one still running gives up instead of finishing last. */
  private generation = 0;
  private running: Promise<void> | null = null;
  /** Notes that changed while a build was running: read again at its end. Null when idle. */
  private changedMeanwhile: Set<string> | null = null;
  /** Notes to save to (value) or drop from (null) the cache. */
  private unsaved = new Map<string, SavedNote | null>();
  private saveTimer: number | null = null;
  /** Notes read by the last build; the rest came from the cache. */
  lastScan = { notes: 0, read: 0 };

  /** `version`: identifies the parsing code. With the card settings, it decides whether saved notes still apply. */
  constructor(private app: App, private settings: () => IndexSettings, private saved: IndexCache | null = null, private version = "") {
    super();
  }

  /** Everything that changes what parsing a note gives. */
  private cacheVersion(): string {
    const s = this.settings();
    return JSON.stringify([this.version, s.braceCloze, s.highlightCloze, !!s.codeBlockCards, s.writeIds]);
  }

  /**
   * Indexes the whole vault. Notes unchanged since they were last parsed come from the cache; the
   * rest are read. Emits "progress" (done, total) along the way and "changed" at the end.
   */
  async build() {
    const gen = ++this.generation;
    this.changedMeanwhile ??= new Set();
    this.running = this.scan(gen).finally(() => {
      if (gen !== this.generation) return;
      this.running = null;
      this.changedMeanwhile = null; // even after an error, later changes must get through
    });
    await this.settled();
  }

  /** Waits for a running scan, or the newer one that replaced it. */
  async settled() {
    while (this.running) await this.running;
  }

  /** The plugin is unloading: stop a running scan. */
  dispose() {
    this.generation++;
    this.running = null;
    if (this.saveTimer) window.clearTimeout(this.saveTimer);
  }

  private async scan(gen: number) {
    const cacheVersion = this.cacheVersion();
    const saved = (await this.saved?.load(cacheVersion)) ?? new Map<string, SavedNote>();
    if (gen !== this.generation) return;
    this.unsaved.clear();

    const files = this.app.vault.getMarkdownFiles();
    const found: (NoteCards | null)[] = new Array<NoteCards | null>(files.length).fill(null);
    let next = 0;
    let done = 0;
    let read = 0;
    let pausedAt = performance.now();
    const worker = async () => {
      while (next < files.length && gen === this.generation) {
        const i = next++;
        const file = files[i];
        if (!this.isExcluded(file)) try {
          // Taken before reading: if the file changes meanwhile, the saved copy won't match it.
          const { mtime, size } = file.stat;
          let note = saved.get(file.path);
          if (!note || note.mtime !== mtime || note.size !== size) {
            read++;
            const text = await this.app.vault.cachedRead(file);
            if (gen !== this.generation) return;
            note = { path: file.path, mtime, size, ...this.parse(file, text) };
            this.unsaved.set(file.path, note);
          }
          saved.delete(file.path);
          found[i] = this.noteCards(file, note);
        } catch (e) {
          // Deleted or unreadable just now: keep what was known and carry on with the rest.
          console.warn(`Talking Cards: couldn't read ${file.path}`, e);
          saved.delete(file.path);
          found[i] = this.notes.get(file.path) ?? null;
        }
        done++;
        if (performance.now() - pausedAt > SLICE) {
          this.trigger("progress", done, files.length);
          await new Promise((r) => window.setTimeout(r, 0));
          pausedAt = performance.now();
        }
      }
    };
    await Promise.all(Array.from({ length: READERS }, worker));
    if (gen !== this.generation) return;

    // In vault order, whatever order the reads finished in: it decides which copy of a duplicate comes first.
    this.notes = new Map(found.filter((n) => n !== null).map((n) => [n.path, n]));
    for (const path of saved.keys()) this.unsaved.set(path, null); // deleted, renamed or now skipped
    const again = this.changedMeanwhile;
    this.changedMeanwhile = null;
    this.lastScan = { notes: files.length, read };
    this.invalidate();
    for (const path of again ?? []) {
      const f = this.app.vault.getAbstractFileByPath(path);
      if (f instanceof TFile) await this.update(f, false).catch((e: unknown) => console.warn(`Talking Cards: couldn't read ${path}`, e));
      else this.remove(path, false);
    }
    this.ready = true;
    this.scheduleSave();
    this.trigger("changed");
  }

  private scheduleSave() {
    if (!this.saved || !this.unsaved.size) return;
    if (this.saveTimer) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => void this.saveCache(), CACHE_SAVE_DELAY);
  }

  /** Writes changed notes to the cache now. */
  async saveCache() {
    if (this.saveTimer) window.clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (!this.saved || this.changedMeanwhile) return; // a build is running; it saves when done
    const list = [...this.unsaved];
    this.unsaved.clear();
    await this.saved.save(this.cacheVersion(), list.flatMap(([, n]) => n ?? []), list.flatMap(([p, n]) => (n ? [] : p)));
  }

  isIgnored(path: string): boolean {
    const s = this.settings();
    if (path.startsWith(s.dataFolder + "/")) return true;
    return s.ignore.some((p) => p && (path.startsWith(p.replace(/\/?$/, "/")) || path.includes(p)));
  }

  /** Files that are never read for cards, whatever they contain. Checked before the cache. */
  private isExcluded(file: TFile): boolean {
    return file.extension !== "md" || this.isIgnored(file.path) || isLogFileName(file.name) || file.name === ACTIVITY_FILE;
  }

  /** The note's card-related frontmatter; undefined while Obsidian hasn't loaded its metadata. */
  private front(file: TFile): NoteFront | undefined {
    const cache = this.app.metadataCache.getFileCache(file);
    if (!cache) return undefined;
    const fm = cache.frontmatter;
    const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
    return { skip: fm?.cards === false, deck: typeof fm?.deck === "string" ? fm.deck : undefined, ttsFront: str(fm?.["tts-front"]), ttsBack: str(fm?.["tts-back"]) };
  }

  private parse(file: TFile, text: string): { blocks: CardBlock[]; front: NoteFront } {
    const front = this.front(file) ?? {};
    if (front.skip) return { blocks: [], front };
    // Most notes have no cards: skip the full parse unless a card marker appears at all.
    const s = this.settings();
    const maybe = text.includes("occlusion") || text.includes("::") || text.includes(";;") || text.includes(">>>") || /^\s*\?\??\s*$/m.test(text) || (s.braceCloze && text.includes("{{")) || (s.highlightCloze && text.includes("=="));
    const blocks = maybe ? parseNote(text, s) : [];
    assignTextIds(blocks, s.writeIds ? ["occlusion"] : undefined);
    return { blocks, front };
  }

  /** The index entry for a note; null if it has no cards. */
  private noteCards(file: TFile, { blocks, front: savedFront }: SavedNote): NoteCards | null {
    const front = this.front(file) ?? savedFront;
    if (!blocks.length || front.skip) return null;
    const s = this.settings();
    const folder = front.deck ?? file.parent?.path ?? "";
    const deck = folder === "/" ? "" : folder;
    const title = file.basename;
    // A note's H1 usually repeats its title; don't show "Organelles › Organelles".
    const withTitle = (ctx: string[]) => (ctx[0]?.trim().toLowerCase() === title.toLowerCase() ? [title, ...ctx.slice(1)] : [title, ...ctx]);
    const cards = blocks.flatMap((b) => {
      const context = withTitle(b.context);
      return expandBlock(b, s).map((c): IndexedCard => {
        const card = Object.assign(c, { context, path: file.path, deck });
        // Cards without an ID yet get a line-number key; make it unique across the vault.
        if (c.blockId.startsWith("~")) {
          card.blockId = `~${file.path}${c.blockId}`;
          card.key = card.blockId + c.key.slice(c.blockId.length);
        }
        return card;
      });
    });
    return { path: file.path, deck, blocks, cards, tts: { front: front.ttsFront, back: front.ttsBack } };
  }

  /** Re-reads one note. With `notify`, emits "edited" (path, old blocks, new blocks) when it had or has cards. */
  async update(file: TFile, notify = true) {
    if (this.changedMeanwhile) return void this.changedMeanwhile.add(file.path);
    if (this.isExcluded(file)) return this.remove(file.path, notify);
    const { mtime, size } = file.stat;
    const text = await this.app.vault.cachedRead(file);
    // A build started while this was reading: let it pick the note up.
    if (this.changedMeanwhile) return void (this.changedMeanwhile as Set<string>).add(file.path);
    const parsed: SavedNote = { path: file.path, mtime, size, ...this.parse(file, text) };
    this.unsaved.set(file.path, parsed);
    this.scheduleSave();
    const { blocks } = parsed;
    const old = this.notes.get(file.path);
    const note = this.noteCards(file, parsed);
    if (!old && !note) return;
    if (old && note && sameCards(old, note)) {
      // Only text around the cards changed (or moved them): new line numbers, nothing to recount.
      old.blocks = blocks;
      return;
    }
    if (note) this.notes.set(file.path, note);
    else this.notes.delete(file.path);
    this.invalidate();
    if (notify) this.trigger("changed");
    if (notify && this.ready) this.trigger("edited", file.path, old?.blocks ?? [], blocks);
  }

  /** Recomputes the card list (dedupe settings changed); notes aren't re-read. */
  refresh() {
    this.invalidate();
    this.trigger("changed");
  }

  remove(path: string, notify = true) {
    if (this.changedMeanwhile) return void this.changedMeanwhile.add(path);
    if (this.saved) {
      this.unsaved.set(path, null);
      this.scheduleSave();
    }
    const had = this.notes.delete(path);
    if (had) this.invalidate();
    if (had && notify) this.trigger("changed");
  }

  private invalidate() {
    this.cache = null;
    this.active = null;
    this.tree = null;
    this.scoped.clear();
  }

  /** New study rules (toggled here or synced from another device). */
  setRules(rules: Rules) {
    this.rules = rules;
    this.invalidate();
    this.trigger("changed");
  }

  get studyRules(): Rules {
    return this.rules;
  }

  /** Whether a folder or note path is switched on for studying. */
  isActive(path: string): boolean {
    return isActive(path, this.rules);
  }

  /** Every copy of every card, in note order: a card written in two notes appears twice. */
  copies(): IndexedCard[] {
    this.cache ??= [...this.notes.values()].flatMap((n) => n.cards);
    return this.cache;
  }

  /**
   * The cards a review serves: every card written in the folder / note / vault. With `dedupe`,
   * copies of the same card count once (they share one history either way).
   * Studying leaves out inactive cards, unless the scope itself was switched off (then the user
   * chose it explicitly). `everything`: no activity filter (Browse, Stats).
   */
  cardsIn(scope: Scope, everything = false): IndexedCard[] {
    const filter = !everything && this.rules.size > 0 && (scope.kind === "all" || this.isActive(scope.value));
    const id = `${scope.kind}\u0000${scope.value}\u0000${filter ? 1 : 0}`;
    let list = this.scoped.get(id);
    if (!list) {
      const s = this.settings();
      const active = filter ? (this.active ??= activeKeys(this.copies(), this.rules)) : null;
      // Whole notes are in or out of a scope, so pick notes rather than checking every card.
      const near = scope.kind === "all" ? this.copies() : [...this.notes.values()].filter((n) => inScope(n, scope)).flatMap((n) => n.cards);
      list = cardsInScope(near, { kind: "all", value: "" }, s.dedupe, s.dedupePrefer, active);
      this.scoped.set(id, list);
    }
    return list;
  }

  /** The folder tree; computed once until the cards or the merge setting change. */
  decks(): DeckNode {
    return (this.tree ??= deckTree(this, this.settings().dedupe));
  }

  /** Every active card in the vault, each once: what "Study all" serves. */
  allCards(): IndexedCard[] {
    return this.cardsIn({ kind: "all", value: "" });
  }
}

/** Same cards with the same text, context and voices; their line numbers may differ. */
function sameCards(a: NoteCards, b: NoteCards): boolean {
  if (a.deck !== b.deck || a.tts.front !== b.tts.front || a.tts.back !== b.tts.back || a.cards.length !== b.cards.length) return false;
  return a.cards.every((x, i) => {
    const y = b.cards[i];
    return x.key === y.key && x.front === y.front && x.back === y.back && JSON.stringify(x.occlusion) === JSON.stringify(y.occlusion) && x.context.length === y.context.length && x.context.every((c, n) => c === y.context[n]);
  });
}

export interface DeckNode {
  name: string;
  path: string;
  cards: number;
  notes: number;
  children: DeckNode[];
}

/**
 * Folder tree of decks. `cards` is what studying that folder serves (sub-folders included), so a
 * card written in two notes under one folder counts once. Folders without cards are left out.
 */
export function deckTree(index: CardIndex, dedupe = true): DeckNode {
  const root: DeckNode = { name: "All cards", path: "", cards: 0, notes: 0, children: [] };
  const keys = new Map<DeckNode, Set<string>>();
  const count = (node: DeckNode, key: string) => {
    if (!dedupe) return void node.cards++;
    let set = keys.get(node);
    if (!set) keys.set(node, (set = new Set()));
    set.add(key);
  };
  const nodeFor = (deck: string, addNote: boolean): DeckNode[] => {
    const chain = [root];
    if (addNote) root.notes++;
    if (!deck) return chain;
    let node = root;
    let path = "";
    for (const part of deck.split("/")) {
      path = path ? `${path}/${part}` : part;
      let child = node.children.find((c) => c.name === part);
      if (!child) node.children.push((child = { name: part, path, cards: 0, notes: 0, children: [] }));
      if (addNote) child.notes++;
      chain.push(child);
      node = child;
    }
    return chain;
  };
  for (const n of index.notes.values()) {
    const chain = nodeFor(n.deck, true);
    for (const c of n.cards) for (const node of chain) count(node, c.key);
  }
  if (dedupe) for (const [node, set] of keys) node.cards = set.size;
  const sort = (n: DeckNode) => {
    n.children.sort((a, b) => a.name.localeCompare(b.name));
    n.children.forEach(sort);
  };
  sort(root);
  return root;
}
