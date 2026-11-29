import { afterEach, describe, expect, it, vi } from "vitest";
import { PaperPetSyncCoordinator } from "../src/sync/sync-coordinator";
import { ZoteroNoteCarrier } from "../src/sync/zotero-note-carrier";
import { hideSyncItems } from "../src/sync/library-visibility";
import {
  createEmptySyncSnapshot,
  hashSyncPayload,
  mergeSyncSnapshots,
  validateSyncSnapshot,
  type SyncCarrier,
  type SyncSessionRecord,
} from "../src/sync/sync-types";
import type { PaperPetDatabase } from "../src/storage/paperpet-database";

afterEach(() => vi.unstubAllGlobals());

function session(
  id: string,
  updatedAt: number,
  updatedBy: string,
): SyncSessionRecord {
  return {
    id,
    deviceID: updatedBy,
    libraryRef: "user",
    itemKey: `ITEM-${id}`,
    sourceKey: `SOURCE-${id}`,
    titleSnapshot: `Title ${id}`,
    startedAt: 1,
    endedAt: 2,
    timezone: "Asia/Shanghai",
    foregroundSeconds: 1,
    effectiveSeconds: 1,
    noteEditingSeconds: 0,
    annotationCount: 0,
    excluded: false,
    deleted: false,
    modelVersion: 2,
    updatedAt,
    updatedBy,
  };
}

describe("PaperPet sync format", () => {
  it("rejects a snapshot whose content hash no longer matches", () => {
    const snapshot = createEmptySyncSnapshot("device-a", 1);
    const tampered = {
      ...snapshot,
      exportedBy: "device-b",
    };
    expect(() => validateSyncSnapshot(tampered)).toThrow("integrity check");
  });

  it("rejects invalid session fields even when the hash matches", () => {
    const snapshot = createEmptySyncSnapshot("device-a", 1);
    const invalid = {
      ...snapshot,
      sessions: [{ ...session("bad", 2, "device-a"), effectiveSeconds: -1 }],
    };
    invalid.contentHash = hashSyncPayload({
      format: invalid.format,
      schemaVersion: invalid.schemaVersion,
      exportedAt: invalid.exportedAt,
      exportedBy: invalid.exportedBy,
      sessions: invalid.sessions,
      events: invalid.events,
      settings: invalid.settings,
    });
    expect(() => validateSyncSnapshot(invalid)).toThrow("invalid records");
  });

  it("merges sessions with deterministic LWW and deduplicates events and settings", () => {
    const local = createEmptySyncSnapshot("device-a", 1);
    local.sessions = [session("same", 10, "device-a")];
    local.events = [
      {
        id: "event-1",
        sessionID: "same",
        type: "selection",
        startedAt: 1,
        endedAt: 2,
        count: 1,
      },
    ];
    local.settings = [
      {
        key: "paperpet.settings",
        valueJSON: "old",
        updatedAt: 10,
        updatedBy: "device-a",
      },
    ];
    local.contentHash = hashSyncPayload({
      format: local.format,
      schemaVersion: local.schemaVersion,
      exportedAt: local.exportedAt,
      exportedBy: local.exportedBy,
      sessions: local.sessions,
      events: local.events,
      settings: local.settings,
    });

    const remote = createEmptySyncSnapshot("device-b", 2);
    remote.sessions = [
      session("same", 10, "device-b"),
      session("remote-only", 20, "device-b"),
    ];
    remote.events = [
      ...local.events,
      {
        id: "event-2",
        sessionID: "remote-only",
        type: "search",
        startedAt: 3,
        endedAt: 4,
        count: 1,
      },
    ];
    remote.settings = [
      {
        key: "paperpet.settings",
        valueJSON: "new",
        updatedAt: 10,
        updatedBy: "device-b",
      },
    ];
    remote.contentHash = hashSyncPayload({
      format: remote.format,
      schemaVersion: remote.schemaVersion,
      exportedAt: remote.exportedAt,
      exportedBy: remote.exportedBy,
      sessions: remote.sessions,
      events: remote.events,
      settings: remote.settings,
    });

    const merged = mergeSyncSnapshots(local, remote, 3, "device-a");
    expect(merged.sessions.map((item) => item.id)).toEqual([
      "remote-only",
      "same",
    ]);
    expect(merged.sessions.find((item) => item.id === "same")?.updatedBy).toBe(
      "device-b",
    );
    expect(merged.events.map((item) => item.id)).toEqual([
      "event-1",
      "event-2",
    ]);
    expect(merged.settings[0]?.valueJSON).toBe("new");
    expect(validateSyncSnapshot(merged)).toEqual(merged);
  });
});

function mockLibrary() {
  const items: Item[] = [];
  const writes = vi.fn();
  let nextID = 1;
  class Item {
    id = 0;
    key = "";
    libraryID = 1;
    parentItemID?: number;
    private content = "";
    private fields = new Map<string, string>();
    constructor(public itemType = "note") {}
    isNote() {
      return this.itemType === "note";
    }
    getNote() {
      return this.content;
    }
    setNote(value: string) {
      this.content = value;
    }
    getField(key: string) {
      return this.fields.get(key) ?? "";
    }
    setField(key: string, value: string) {
      this.fields.set(key, value);
    }
    getNotes() {
      return items
        .filter((item) => item.parentItemID === this.id)
        .map((item) => item.id);
    }
    get parentItem() {
      return items.find((item) => item.id === this.parentItemID);
    }
    async saveTx() {
      writes();
      if (!this.id) {
        this.id = nextID++;
        this.key = String(this.id).padStart(8, "0");
        items.push(this);
      }
      return this.id;
    }
  }
  const useItems = (visible = items) =>
    vi.stubGlobal("Zotero", {
      Libraries: { userLibraryID: 1 },
      Items: {
        getAll: vi.fn(async (_libraryID: number, onlyTopLevel: boolean) =>
          visible.filter((item) => !onlyTopLevel || !item.parentItemID),
        ),
        getAsync: vi.fn(async (ids: number[]) =>
          visible.filter((item) => ids.includes(item.id)),
        ),
        get: (id: number) => visible.find((item) => item.id === id),
      },
      Item,
      logError: vi.fn(),
    });
  useItems();
  return {
    items,
    Item,
    useItems,
    writes,
    notes: () => items.filter((item) => item.isNote()),
  };
}

describe("ZoteroNoteCarrier", () => {
  it("writes one child note per device beneath a shared parent", async () => {
    const library = mockLibrary();
    const a = new ZoteroNoteCarrier();
    const b = new ZoteroNoteCarrier();
    const first = createEmptySyncSnapshot("device-a", 1);
    const second = createEmptySyncSnapshot("device-b", 2);

    await a.write("device-a", first);
    await b.write("device-b", second);
    const notes = library.notes();
    expect(notes).toHaveLength(2);
    expect(notes[0].getNote()).toContain("paperpet-sync-v3-inline:device-a:");
    await expect(a.readAll()).resolves.toEqual([first, second]);
    await expect(a.readOwn("device-a")).resolves.toEqual(first);
    await a.write("device-a", first);
    expect(notes).toHaveLength(2);
    await new ZoteroNoteCarrier().write("device-a", first);
    expect(notes).toHaveLength(2);
    expect(library.items).toHaveLength(3);
    expect(library.items[0].getField("title")).toBe("PaperPet");
    expect(library.notes().map((note) => note.parentItemID)).toEqual([
      library.items[0].id,
      library.items[0].id,
    ]);
  });

  it("migrates an oversized V2 note into short chunks and waits for all chunks", async () => {
    const snapshot = createEmptySyncSnapshot("device-a", 3);
    snapshot.sessions = Array.from({ length: 180 }, (_, index) => ({
      ...session(String(index), index + 1, "device-a"),
      titleSnapshot: `Paper ${index} ${"长标题".repeat(30)}`,
    }));
    snapshot.contentHash = hashSyncPayload({
      format: snapshot.format,
      schemaVersion: snapshot.schemaVersion,
      exportedAt: snapshot.exportedAt,
      exportedBy: snapshot.exportedBy,
      sessions: snapshot.sessions,
      events: snapshot.events,
      settings: snapshot.settings,
    });
    const oldContent = `<div><p>paperpet-sync-v2:device-a:${encodeURIComponent(JSON.stringify(snapshot))}</p></div>`;
    expect(oldContent.length).toBeGreaterThan(16_000);

    const library = mockLibrary();
    const old = new library.Item();
    old.setNote(oldContent);
    await old.saveTx();
    const carrier = new ZoteroNoteCarrier();
    await expect(carrier.readAll()).resolves.toEqual([snapshot]);
    // The coordinator must rewrite V2 even if the data itself is unchanged.
    await expect(carrier.readOwn("device-a")).resolves.toBeUndefined();
    await carrier.write("device-a", snapshot);
    const notes = library.notes();
    expect(notes[0]).toBe(old);
    expect(old.parentItemID).toBe(library.items[1].id);
    expect(notes[0].getNote()).toContain("paperpet-sync-v3-manifest:");
    expect(notes.length).toBeGreaterThan(2);
    expect(notes.every((note) => note.getNote().length <= 16_000)).toBe(true);
    await expect(carrier.readAll()).resolves.toEqual([snapshot]);
    await expect(carrier.readOwn("device-a")).resolves.toEqual(snapshot);

    const noteCount = notes.length;
    const previousContents = notes.map((note) => note.getNote());
    const updated = {
      ...snapshot,
      exportedAt: 5,
      sessions: snapshot.sessions.map((record, index) =>
        index === snapshot.sessions.length - 1
          ? { ...record, titleSnapshot: `${record.titleSnapshot} revised` }
          : record,
      ),
    };
    updated.contentHash = hashSyncPayload({
      format: updated.format,
      schemaVersion: updated.schemaVersion,
      exportedAt: updated.exportedAt,
      exportedBy: updated.exportedBy,
      sessions: updated.sessions,
      events: updated.events,
      settings: updated.settings,
    });
    await carrier.write("device-a", updated);
    expect(
      notes.filter((note, index) => note.getNote() !== previousContents[index])
        .length,
    ).toBeLessThan(noteCount);
    await expect(carrier.readAll()).resolves.toEqual([updated]);
    const currentManifest = notes[0].getNote();
    notes[0].setNote(previousContents[0]);
    await expect(carrier.readAll()).resolves.toEqual([]);
    notes[0].setNote(currentManifest);

    const writesBeforeRepeat = library.writes.mock.calls.length;
    await carrier.write("device-a", updated);
    expect(notes).toHaveLength(noteCount);
    expect(library.writes).toHaveBeenCalledTimes(writesBeforeRepeat);

    const missing = notes.find(
      (note) =>
        note.getNote().includes("paperpet-sync-v3-chunk:device-a:") &&
        note.getNote().includes(":1:"),
    );
    expect(missing).toBeDefined();
    const remoteNotes = library.items.filter((item) => item !== missing);
    library.useItems(remoteNotes);
    await expect(new ZoteroNoteCarrier().readAll()).resolves.toEqual([]);
    remoteNotes.push(missing!);
    await expect(new ZoteroNoteCarrier().readAll()).resolves.toEqual([updated]);

    library.useItems();
    const small = createEmptySyncSnapshot("device-a", 4);
    await carrier.write("device-a", small);
    expect(notes).toHaveLength(noteCount);
    expect(
      notes.filter((note) =>
        note.getNote().includes("paperpet-sync-v3-spare:"),
      ),
    ).toHaveLength(noteCount - 1);
    await expect(carrier.readAll()).resolves.toEqual([small]);
    await carrier.write("device-a", updated);
    expect(notes).toHaveLength(noteCount);
    await expect(carrier.readAll()).resolves.toEqual([updated]);
  });

  it("reparents existing device notes by ID and converges on the same parent", async () => {
    const library = mockLibrary();
    const carrier = new ZoteroNoteCarrier();
    const first = createEmptySyncSnapshot("device-a", 1);
    const second = createEmptySyncSnapshot("device-b", 2);
    const unrelated = new library.Item("computerProgram");
    unrelated.setField("title", "PaperPet");
    await unrelated.saveTx();
    const loose = new library.Item();
    loose.setNote(
      "<p>paperpet-sync-v3-inline:device-a:" +
        encodeURIComponent(JSON.stringify(first)) +
        "</p>",
    );
    await loose.saveTx();

    await carrier.organize("device-a");
    const originalID = loose.id;
    const originalParent = loose.parentItemID;
    expect(originalParent).toBeDefined();
    expect(originalParent).not.toBe(unrelated.id);

    const duplicate = new library.Item("computerProgram");
    duplicate.setField("extra", "PaperPet-Sync-Container: 1");
    await duplicate.saveTx();
    loose.parentItemID = duplicate.id;
    const otherDevice = new library.Item();
    otherDevice.parentItemID = duplicate.id;
    otherDevice.setNote(
      "<p>paperpet-sync-v3-inline:device-b:" +
        encodeURIComponent(JSON.stringify(second)) +
        "</p>",
    );
    await otherDevice.saveTx();

    await carrier.organize("device-a");
    expect(loose.id).toBe(originalID);
    expect(loose.parentItemID).toBe(originalParent);
    expect(otherDevice.parentItemID).toBe(duplicate.id);
    expect(await carrier.readAll()).toEqual([first, second]);
    await carrier.organize("device-b");
    expect(otherDevice.parentItemID).toBe(originalParent);
  });

  it("still reads the legacy shared note", async () => {
    const snapshot = createEmptySyncSnapshot("old-device", 1);
    vi.stubGlobal("Zotero", {
      Libraries: { userLibraryID: 1 },
      Items: {
        getAll: vi.fn().mockResolvedValue([
          {
            isNote: () => true,
            getNote: () =>
              `<!-- paperpet-sync-v1 -->\n${JSON.stringify(snapshot)}`,
          },
        ]),
      },
    });
    const carrier = new ZoteroNoteCarrier();
    await expect(carrier.readAll()).resolves.toEqual([snapshot]);
    await expect(carrier.readOwn("old-device")).resolves.toBeUndefined();
  });
});

describe("PaperPet sync visibility", () => {
  it("filters the main list and item notifications, then restores both hooks", async () => {
    const library = mockLibrary();
    const ordinary = new library.Item("computerProgram");
    ordinary.setField("title", "PaperPet");
    await ordinary.saveTx();
    await new ZoteroNoteCarrier().write(
      "device-a",
      createEmptySyncSnapshot("device-a", 1),
    );

    const getItems = async () => library.items;
    const row = { getItems, isTrash: () => provider.viewMode === "trash" };
    let listed: typeof library.items = [];
    const refresh = async () => {
      listed = await row.getItems();
    };
    const notify = vi.fn();
    const provider = {
      collectionTreeRows: [row],
      viewMode: "default",
      _refresh: refresh,
      notify,
    };
    const window = {
      ZoteroPane: { itemsView: { rowProvider: provider } },
    } as unknown as _ZoteroTypes.MainWindow;
    const restore = hideSyncItems(window);
    await provider._refresh();
    expect(listed).toEqual([ordinary]);
    expect(row.getItems).toBe(getItems);
    provider.notify(
      "add",
      "item",
      library.items.map((item) => item.id),
      {},
    );
    expect(notify).toHaveBeenCalledWith("add", "item", [ordinary.id], {});

    provider.viewMode = "trash";
    await provider._refresh();
    expect(listed).toEqual(library.items);
    restore?.();
    expect(provider._refresh).toBe(refresh);
    expect(provider.notify).toBe(notify);
    provider.viewMode = "default";
    await provider._refresh();
    expect(listed).toEqual(library.items);
  });
});

describe("PaperPetSyncCoordinator", () => {
  it("reports a damaged carrier without importing partial data", async () => {
    const mergeSyncSnapshot = vi.fn();
    vi.stubGlobal("Zotero", {
      Notifier: {
        registerObserver: () => "observer",
        unregisterObserver: vi.fn(),
      },
      getMainWindows: () => [],
      logError: vi.fn(),
    });
    const database = {
      getOrCreateDeviceID: vi.fn().mockResolvedValue("device-a"),
      mergeSyncSnapshot,
    } as unknown as PaperPetDatabase;
    const carrier: SyncCarrier = {
      readAll: vi
        .fn()
        .mockRejectedValue(
          new Error("PaperPet sync data failed its integrity check"),
        ),
      readOwn: vi.fn(),
      write: vi.fn(),
    };
    const coordinator = new PaperPetSyncCoordinator(database, carrier);

    await coordinator.initialize(true);
    expect(coordinator.getStatus().code).toBe("error");
    await expect(coordinator.syncNow()).rejects.toThrow("integrity check");
    expect(mergeSyncSnapshot).not.toHaveBeenCalled();
    expect(carrier.write).not.toHaveBeenCalled();
  });

  it("pulls when Zotero reports an item change and unregisters on shutdown", async () => {
    const notify = vi.fn();
    const unregisterObserver = vi.fn();
    const syncZotero = vi.fn();
    let notifyCallback: (() => void) | undefined;
    let pollCallback: (() => void) | undefined;
    vi.stubGlobal("Zotero", {
      Notifier: {
        registerObserver: vi.fn((observer: { notify: typeof notify }) => {
          notify.mockImplementation(observer.notify);
          return "observer";
        }),
        unregisterObserver,
      },
      getMainWindows: () => [
        {
          setTimeout: (callback: () => void) => {
            notifyCallback = callback;
            return 1;
          },
          clearTimeout: vi.fn(),
          setInterval: vi.fn((callback: () => void) => {
            pollCallback = callback;
            return 2;
          }),
          clearInterval: vi.fn(),
          ZoteroPane: { sync: syncZotero },
        },
      ],
      Items: { get: (id: number) => ({ isNote: () => id === 1 }) },
      logError: vi.fn(),
    });
    const database = {
      getOrCreateDeviceID: vi.fn().mockResolvedValue("device-a"),
      mergeSyncSnapshot: vi
        .fn()
        .mockResolvedValue({ sessions: 0, events: 0, settings: 0 }),
      exportSyncSnapshot: vi
        .fn()
        .mockResolvedValue(createEmptySyncSnapshot("device-a", 1)),
    } as unknown as PaperPetDatabase;
    const carrier: SyncCarrier = {
      readAll: vi.fn().mockResolvedValue([]),
      readOwn: vi.fn().mockResolvedValue(undefined),
      write: vi.fn(),
    };
    const coordinator = new PaperPetSyncCoordinator(database, carrier);

    await coordinator.initialize(true);
    expect(carrier.readAll).toHaveBeenCalledTimes(1);
    await coordinator.readNow();
    expect(carrier.readAll).toHaveBeenCalledTimes(2);
    expect(syncZotero).toHaveBeenCalledTimes(1);
    vi.mocked(carrier.readAll).mockResolvedValue([
      createEmptySyncSnapshot("device-b", 2),
    ]);
    pollCallback?.();
    await coordinator.pull();
    expect(carrier.readAll).toHaveBeenCalledTimes(4);
    expect(coordinator.getStatus().peerCount).toBe(1);
    notify("modify", "item", [2]);
    expect(carrier.readAll).toHaveBeenCalledTimes(4);
    notify("modify", "item", [1]);
    notifyCallback?.();
    await Promise.resolve();
    await coordinator.pull();
    expect(carrier.readAll).toHaveBeenCalledTimes(6);

    await coordinator.shutdown();
    expect(unregisterObserver).toHaveBeenCalledWith("observer");
  });

  it("keeps disabled sync local and reports the disabled state", async () => {
    const database = {
      getOrCreateDeviceID: vi.fn().mockResolvedValue("device-a"),
    } as unknown as PaperPetDatabase;
    const carrier: SyncCarrier = {
      readAll: vi.fn(),
      readOwn: vi.fn(),
      write: vi.fn(),
    };
    const coordinator = new PaperPetSyncCoordinator(database, carrier);

    await coordinator.initialize(false);
    coordinator.markDirty();

    expect(coordinator.getStatus()).toEqual({
      code: "disabled",
      message: "同步未启用",
    });
    expect(carrier.readAll).not.toHaveBeenCalled();
    expect(carrier.write).not.toHaveBeenCalled();
  });
});
