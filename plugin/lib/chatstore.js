/* global Zotero, IOUtils, PathUtils, AISummary */
"use strict";

/**
 * Saves chats to files in Zotero's data folder ("ai-summary-chats"), one JSON
 * file per chat, after every question and answer. A chat is found again by
 * what it is about: an item, a set of items, a collection or a library.
 */
AISummary.ChatStore = {
  DIR_NAME: "ai-summary-chats",
  MAX_FILES: 300,
  index: [], // [{ key, kind, label, updated, count, libraryID, itemKeys, collectionKey }], newest first
  ready: null,

  dir() {
    return PathUtils.join(Zotero.DataDirectory.dir, this.DIR_NAME);
  },

  fileFor(key) {
    return PathUtils.join(this.dir(), String(key).replace(/[^A-Za-z0-9_-]/g, "_") + ".json");
  },

  /** Short stable hash for a list of item keys. */
  hash(text) {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, "0");
  },

  /** The identity of a chat: what it is about, in terms that survive a restart. */
  keyFor({ kind, libraryID, itemKeys, collectionKey }) {
    if (kind === "library") return "library-" + libraryID;
    if (kind === "collection" && collectionKey) return "collection-" + libraryID + "-" + collectionKey;
    const keys = (itemKeys || []).slice().sort();
    if (kind === "item" || keys.length === 1) return "item-" + libraryID + "-" + keys[0];
    return "items-" + libraryID + "-" + keys.length + "-" + this.hash(keys.join(","));
  },

  itemKeysOf(itemIDs) {
    return Zotero.Items.get(itemIDs || []).filter(Boolean).map(i => i.key);
  },

  /** Plain data for the file. Unfinished and failed answers are left out. */
  serialize(session) {
    const keyOf = (id) => {
      const it = Zotero.Items.get(id);
      return it ? it.key : null;
    };
    const messages = [];
    for (const m of session.messages) {
      if (m.pending) continue;
      if (m.role === "assistant" && (!m.content || !m.content.trim())) continue;
      const out = { role: m.role, content: m.content };
      for (const f of ["display", "truncated", "stopped", "model"]) if (m[f]) out[f] = m[f];
      if (m.citations && m.citations.length) out.citations = m.citations;
      if (m.sources && m.sources.length) {
        out.sources = m.sources.map(s => ({ index: s.index, itemKey: keyOf(s.itemID), title: s.title }));
      }
      messages.push(out);
    }
    return {
      version: 1,
      key: session.storeKey,
      kind: session.kind,
      label: session.label,
      libraryID: session.libraryID,
      itemKeys: session.kind === "library" ? [] : this.itemKeysOf(session.itemIDs),
      collectionKey: session.collectionKey || null,
      updated: new Date().toISOString(),
      messages
    };
  },

  /** Turn saved messages back into chat messages (item keys back to item IDs). */
  deserializeMessages(data) {
    return (data.messages || []).map((m) => {
      const out = Object.assign({}, m);
      if (m.sources) {
        out.sources = m.sources.map((s) => {
          const it = s.itemKey && Zotero.Items.getByLibraryAndKey(data.libraryID, s.itemKey);
          return { index: s.index, itemID: it ? it.id : null, title: s.title };
        }).filter(s => s.itemID);
      }
      return out;
    });
  },

  indexEntry(data) {
    return {
      key: data.key,
      kind: data.kind,
      label: data.label,
      updated: data.updated,
      count: (data.messages || []).filter(m => m.role === "user").length,
      libraryID: data.libraryID,
      itemKeys: data.itemKeys || [],
      collectionKey: data.collectionKey || null
    };
  },

  updateIndex(entry, removeKey) {
    this.index = this.index.filter(e => e.key !== (entry ? entry.key : removeKey));
    if (entry) this.index.unshift(entry);
    this.index.sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
  },

  /** Read all saved chats into the index (called at startup). */
  async init() {
    if (!this.ready) {
      this.ready = (async () => {
        const dir = this.dir();
        if (!(await IOUtils.exists(dir))) return;
        const entries = [];
        for (const path of await IOUtils.getChildren(dir)) {
          if (!path.endsWith(".json")) continue;
          try {
            const data = await IOUtils.readJSON(path);
            if (data && data.key) entries.push(this.indexEntry(data));
          } catch (e) {
            AISummary.log("Skipping unreadable chat file " + path + ": " + e);
          }
        }
        entries.sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
        this.index = entries;
        // Keep the folder from growing without limit.
        for (const old of entries.slice(this.MAX_FILES)) {
          try { await IOUtils.remove(this.fileFor(old.key)); } catch (e) { /* ignore */ }
        }
        this.index = entries.slice(0, this.MAX_FILES);
      })().catch(e => AISummary.log("Could not read saved chats: " + e));
    }
    return this.ready;
  },

  /** Save a chat (or remove its file when it has no messages). Saves for one chat run in order. */
  save(session) {
    if (!session.storeKey) return Promise.resolve();
    const run = async () => {
      const data = this.serialize(session);
      if (!data.messages.length) return this.remove(session.storeKey);
      await IOUtils.makeDirectory(this.dir(), { ignoreExisting: true, createAncestors: true });
      const path = this.fileFor(data.key);
      await IOUtils.writeJSON(path, data, { tmpPath: path + ".tmp" });
      this.updateIndex(this.indexEntry(data));
    };
    session.saveChain = (session.saveChain || Promise.resolve())
      .then(run)
      .catch(e => AISummary.log("Could not save chat: " + e));
    return session.saveChain;
  },

  async remove(key) {
    try {
      await IOUtils.remove(this.fileFor(key), { ignoreAbsent: true });
    } catch (e) {
      AISummary.log("Could not delete saved chat: " + e);
    }
    this.updateIndex(null, key);
  },

  async load(key) {
    try {
      const path = this.fileFor(key);
      if (!(await IOUtils.exists(path))) return null;
      return await IOUtils.readJSON(path);
    } catch (e) {
      AISummary.log("Could not read saved chat " + key + ": " + e);
      return null;
    }
  },

  /** Fill a new, empty chat with its saved conversation, if there is one. */
  async restore(session) {
    const data = await this.load(session.storeKey);
    if (!data || !data.messages || !data.messages.length) return;
    if (session.messages.length || session.busy) return; // already in use
    session.messages = this.deserializeMessages(data);
    const when = new Date(data.updated);
    session.status = "Saved chat restored (last used " + (isNaN(when) ? "earlier" : when.toLocaleString()) + ")";
    AISummary.Chat.notify(session, "full");
  },

  /** Open a chat from the "Recent chats" list: returns its session. */
  async open(key) {
    const entry = this.index.find(e => e.key === key) || (await this.load(key));
    if (!entry) throw new Error("This saved chat no longer exists.");
    const Chat = AISummary.Chat;
    if (entry.kind === "library") return Chat.sessionFor({ kind: "library", libraryID: entry.libraryID });
    const items = (entry.itemKeys || [])
      .map(k => Zotero.Items.getByLibraryAndKey(entry.libraryID, k))
      .filter(it => it && !it.deleted && it.isRegularItem());
    if (!items.length) throw new Error("The items in this chat are no longer in your library.");
    let collectionID = null;
    if (entry.kind === "collection" && entry.collectionKey) {
      const coll = Zotero.Collections.getByLibraryAndKey(entry.libraryID, entry.collectionKey);
      if (coll) collectionID = coll.id;
    }
    return Chat.sessionFor({
      kind: entry.kind === "collection" && collectionID ? "collection" : items.length === 1 ? "item" : "items",
      items,
      label: entry.label,
      collectionID,
      storeKey: entry.key
    });
  },

  describe(entry) {
    const when = new Date(entry.updated);
    const date = isNaN(when) ? "" : when.toLocaleDateString();
    const icon = { library: "\uD83D\uDD0E", collection: "\uD83D\uDCC1", items: "\uD83D\uDCDA", item: "\uD83D\uDCC4" }[entry.kind] || "";
    return icon + " " + AISummary.Chat.shorten(entry.label || "Chat", 60)
      + " \u00B7 " + entry.count + (entry.count === 1 ? " question" : " questions")
      + (date ? " \u00B7 " + date : "");
  }
};
