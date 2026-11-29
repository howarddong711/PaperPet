import { isPaperPetSyncItem } from "./zotero-note-carrier";

interface CollectionRow {
  getItems(): Promise<Zotero.Item[]>;
  isTrash(): boolean;
}

// Zotero 10 doesn't expose a public item filter API. Scope the hooks to
// the row provider of each main library tree so Zotero.Search stays intact.
interface LibraryRowProvider {
  collectionTreeRows: CollectionRow[];
  viewMode: string;
  _refresh(options?: unknown): Promise<void>;
  notify: _ZoteroTypes.Notifier.Notify;
}

export function hideSyncItems(
  window: _ZoteroTypes.MainWindow,
): (() => void) | undefined {
  const tree = window.ZoteroPane.itemsView as
    | {
        rowProvider?: LibraryRowProvider;
        refreshAndMaintainSelection?: () => Promise<void>;
      }
    | false;
  if (!tree) return;
  const provider = tree.rowProvider;
  if (
    !provider ||
    typeof provider._refresh !== "function" ||
    typeof provider.notify !== "function"
  )
    return;

  const originalRefresh = provider._refresh;
  const originalNotify = provider.notify;
  let active = true;
  const rowFilters = new Map<
    CollectionRow,
    {
      uses: number;
      release: () => void;
    }
  >();

  const refresh: LibraryRowProvider["_refresh"] = async function (
    this: LibraryRowProvider,
    options,
  ) {
    const rows = this.collectionTreeRows.filter((row) => !row.isTrash());
    for (const row of rows) {
      const current = rowFilters.get(row);
      if (current) {
        current.uses++;
        continue;
      }
      const original = row.getItems;
      const filtered: CollectionRow["getItems"] = async function (
        this: CollectionRow,
      ) {
        const items = await original.call(this);
        return active
          ? items.filter((item) => !isPaperPetSyncItem(item))
          : items;
      };
      row.getItems = filtered;
      rowFilters.set(row, {
        uses: 1,
        release: () => {
          if (row.getItems === filtered) row.getItems = original;
        },
      });
    }
    try {
      await originalRefresh.call(this, options);
    } finally {
      for (const row of rows) {
        const filter = rowFilters.get(row);
        if (filter && --filter.uses === 0) {
          filter.release();
          rowFilters.delete(row);
        }
      }
    }
  };

  const notify: LibraryRowProvider["notify"] = function (
    this: LibraryRowProvider,
    action,
    type,
    ids,
    extraData,
  ) {
    if (
      active &&
      type === "item" &&
      (action === "add" || action === "modify") &&
      this.viewMode !== "trash"
    ) {
      const visible = ids.map(Number).filter((id) => {
        const item = Zotero.Items.get(id);
        return !item || !isPaperPetSyncItem(item);
      });
      if (visible.length === 0) return;
      return originalNotify.call(this, action, type, visible, extraData);
    }
    return originalNotify.call(this, action, type, ids, extraData);
  };

  provider._refresh = refresh;
  provider.notify = notify;
  const refreshTree = () => {
    if (provider.collectionTreeRows.length) {
      void tree.refreshAndMaintainSelection?.().catch(Zotero.logError);
    }
  };
  refreshTree();
  return () => {
    active = false;
    if (provider._refresh === refresh) provider._refresh = originalRefresh;
    if (provider.notify === notify) provider.notify = originalNotify;
    for (const filter of rowFilters.values()) filter.release();
    rowFilters.clear();
    if (!window.closed) refreshTree();
  };
}
