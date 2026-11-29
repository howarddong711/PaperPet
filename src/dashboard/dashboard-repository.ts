import { PaperPetDatabase } from "../storage/paperpet-database";
import { isReadingStorageItem } from "../tracking/reading-item";

const EXCLUDE_STORAGE_ITEMS = `(library_id, item_key) NOT IN (
  SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]')
  FROM json_each(?)
)`;

export interface DailyReadingPoint {
  date: string;
  foregroundSeconds: number;
  effectiveSeconds: number;
  noteEditingSeconds: number;
  sessionCount: number;
}

export interface BehaviorCount {
  type: string;
  count: number;
}

export interface RecentReadingItem {
  libraryID: number;
  itemKey: string;
  attachmentKey: string;
  title: string;
  foregroundSeconds: number;
  effectiveSeconds: number;
  noteEditingSeconds: number;
  sessionCount: number;
  annotationCount: number;
  lastReadAt: number;
}

export type ReadingSourceFilter =
  "all" | "local" | "remote" | `device:${string}`;

export interface ReadingSourceSummary {
  deviceID: string;
  sessionCount: number;
  effectiveSeconds: number;
  lastReadAt: number;
}

export interface ReadingOverviewData {
  daily: DailyReadingPoint[];
  behaviors: BehaviorCount[];
  recentItems: RecentReadingItem[];
  foregroundSeconds: number;
  effectiveSeconds: number;
  noteEditingSeconds: number;
  sessionCount: number;
  paperCount: number;
  startDate: string;
  endDate: string;
  localDeviceID: string;
  sources: ReadingSourceSummary[];
}

export interface ReadingSessionRow {
  id: string;
  deviceID: string;
  startedAt: number;
  endedAt?: number;
  foregroundSeconds: number;
  effectiveSeconds: number;
  noteEditingSeconds: number;
  annotationCount: number;
  excluded: boolean;
}

export interface ItemReadingDetail {
  item: RecentReadingItem;
  localDeviceID: string;
  daily: DailyReadingPoint[];
  sessions: ReadingSessionRow[];
  selectionCount: number;
  searchCount: number;
}

export class DashboardRepository {
  public constructor(private readonly database: PaperPetDatabase) {}

  public async getOverview(
    range: number | { startDate: string; endDate: string } = 30,
    now = Date.now(),
    source: ReadingSourceFilter = "all",
  ): Promise<ReadingOverviewData> {
    const normalized = normalizeRange(range, now);
    const { startDate, endDate, cutoff, endExclusive, days } = normalized;
    const localDeviceID = await this.database.getOrCreateDeviceID();
    const exactDeviceID = source.startsWith("device:")
      ? source.slice(7)
      : undefined;
    const sourceClause =
      source === "all"
        ? ""
        : source === "remote"
          ? " AND device_id <> ?"
          : " AND device_id = ?";
    const sourceParams =
      source === "all" ? [] : [exactDeviceID ?? localDeviceID];
    const rangeParams = [cutoff, endExclusive, ...sourceParams];
    const rangeClause = `started_at >= ? AND started_at < ?
      AND deleted = 0 AND excluded = 0`;
    const excludedItems = JSON.stringify(
      await this.getStorageItems(rangeClause, [cutoff, endExclusive]),
    );
    const sessions = `SELECT * FROM reading_sessions
      WHERE ${rangeClause}${sourceClause} AND ${EXCLUDE_STORAGE_ITEMS}`;
    const reportParams = [...rangeParams, excludedItems];
    const [dailyRows, behaviorRows, itemRows, totalRows, sourceRows] =
      await Promise.all([
        this.database.db.queryAsync(
          `SELECT strftime('%Y-%m-%d', started_at / 1000, 'unixepoch', 'localtime') AS local_date,
          SUM(foreground_seconds) AS foreground_seconds,
          SUM(effective_seconds) AS effective_seconds,
          SUM(note_editing_seconds) AS note_editing_seconds,
          COUNT(*) AS session_count
        FROM (${sessions})
        GROUP BY local_date
        ORDER BY local_date`,
          reportParams,
        ),
        this.database.db.queryAsync(
          `SELECT semantic_events.event_type, SUM(semantic_events.event_count) AS event_count
        FROM semantic_events
        JOIN (${sessions}) AS report_sessions ON report_sessions.id = semantic_events.session_id
        WHERE semantic_events.started_at >= ? AND semantic_events.started_at < ?
        GROUP BY semantic_events.event_type
        ORDER BY event_count DESC`,
          [...reportParams, cutoff, endExclusive],
        ),
        this.database.db.queryAsync(
          `SELECT library_id, item_key,
          MAX(CASE WHEN source_rank = 1 THEN attachment_key END) AS attachment_key,
          MAX(CASE WHEN source_rank = 1 THEN title_snapshot END) AS title_snapshot,
          SUM(foreground_seconds) AS foreground_seconds,
          SUM(effective_seconds) AS effective_seconds, COUNT(*) AS session_count,
          SUM(note_editing_seconds) AS note_editing_seconds,
          SUM(annotation_count) AS annotation_count, MAX(started_at) AS last_read_at
        FROM (
          SELECT *, ROW_NUMBER() OVER (
            PARTITION BY library_id, item_key ORDER BY started_at DESC, id DESC
          ) AS source_rank
          FROM (${sessions})
        )
        GROUP BY library_id, item_key
        ORDER BY last_read_at DESC, library_id, item_key
        LIMIT 12`,
          reportParams,
        ),
        this.database.db.queryAsync(
          `SELECT SUM(foreground_seconds) AS foreground_seconds,
          SUM(effective_seconds) AS effective_seconds,
          SUM(note_editing_seconds) AS note_editing_seconds,
          COUNT(*) AS session_count,
          COUNT(DISTINCT library_id || ':' || item_key) AS paper_count
        FROM (${sessions})`,
          reportParams,
        ),
        this.database.db.queryAsync(
          `SELECT device_id, COUNT(*) AS session_count,
          SUM(effective_seconds) AS effective_seconds,
          MAX(started_at) AS last_read_at
         FROM reading_sessions
         WHERE ${rangeClause} AND ${EXCLUDE_STORAGE_ITEMS}
         GROUP BY device_id ORDER BY last_read_at DESC`,
          [cutoff, endExclusive, excludedItems],
        ),
      ]);

    const dailyByDate = new Map(
      (dailyRows ?? []).map((row) => {
        const values = row as Record<string, unknown>;
        return [String(values.local_date), mapDaily(values)] as const;
      }),
    );
    const daily = Array.from({ length: days }, (_, index) => {
      const day = new Date(cutoff);
      day.setDate(day.getDate() + index);
      const date = localDateFor(day.getTime());
      return (
        dailyByDate.get(date) ?? {
          date,
          foregroundSeconds: 0,
          effectiveSeconds: 0,
          noteEditingSeconds: 0,
          sessionCount: 0,
        }
      );
    });
    const totals = totalRows?.[0] as Record<string, unknown> | undefined;
    return {
      daily,
      behaviors: (behaviorRows ?? []).map((row) => {
        const values = row as Record<string, unknown>;
        return {
          type: String(values.event_type),
          count: Number(values.event_count),
        };
      }),
      recentItems: (itemRows ?? []).map((row) => mapRecentItem(row)),
      foregroundSeconds: Number(totals?.foreground_seconds ?? 0),
      effectiveSeconds: Number(totals?.effective_seconds ?? 0),
      noteEditingSeconds: Number(totals?.note_editing_seconds ?? 0),
      sessionCount: Number(totals?.session_count ?? 0),
      paperCount: Number(totals?.paper_count ?? 0),
      startDate,
      endDate,
      localDeviceID,
      sources: (sourceRows ?? []).map((row) => {
        const values = row as Record<string, unknown>;
        return {
          deviceID: String(values.device_id),
          sessionCount: Number(values.session_count),
          effectiveSeconds: Number(values.effective_seconds),
          lastReadAt: Number(values.last_read_at),
        };
      }),
    };
  }

  private async getStorageItems(
    rangeClause: string,
    rangeParams: (string | number)[],
  ): Promise<[number, string][]> {
    const rows = await this.database.db.queryAsync(
      `SELECT DISTINCT library_id, item_key FROM reading_sessions WHERE ${rangeClause}`,
      rangeParams,
    );
    const ids = (rows ?? []).flatMap((row) => {
      const id = Zotero.Items.getIDFromLibraryAndKey(
        Number(row.library_id),
        String(row.item_key),
      );
      return id ? [id] : [];
    });
    if (!ids.length) return [];
    const items = await Zotero.Items.getAsync(ids);
    return items
      .filter(isReadingStorageItem)
      .map((item) => [item.libraryID, item.key]);
  }

  public async getItemDetail(
    item: RecentReadingItem,
  ): Promise<ItemReadingDetail> {
    const localDeviceID = await this.database.getOrCreateDeviceID();
    const [dailyRows, totalRows, sessionRows] = await Promise.all([
      this.database.db.queryAsync(
        `SELECT local_date,
          SUM(foreground_seconds) AS foreground_seconds,
          SUM(effective_seconds) AS effective_seconds,
          SUM(note_editing_seconds) AS note_editing_seconds,
          SUM(session_count) AS session_count
        FROM daily_item_stats
        WHERE library_id = ? AND item_key = ?
        GROUP BY local_date ORDER BY local_date DESC LIMIT 30`,
        [item.libraryID, item.itemKey],
      ),
      this.database.db.queryAsync(
        `SELECT library_id, item_key,
          SUM(CASE WHEN excluded = 0 THEN foreground_seconds ELSE 0 END) AS foreground_seconds,
          SUM(CASE WHEN excluded = 0 THEN effective_seconds ELSE 0 END) AS effective_seconds,
          SUM(CASE WHEN excluded = 0 THEN note_editing_seconds ELSE 0 END) AS note_editing_seconds,
          SUM(CASE WHEN excluded = 0 THEN 1 ELSE 0 END) AS session_count,
          SUM(CASE WHEN excluded = 0 THEN annotation_count ELSE 0 END) AS annotation_count,
          MAX(started_at) AS last_read_at
        FROM reading_sessions
        WHERE library_id = ? AND item_key = ? AND deleted = 0
        GROUP BY library_id, item_key`,
        [item.libraryID, item.itemKey],
      ),
      this.database.db.queryAsync(
        `SELECT id, device_id, started_at, ended_at, foreground_seconds,
          effective_seconds, note_editing_seconds, annotation_count, excluded
        FROM reading_sessions
        WHERE library_id = ? AND item_key = ?
          AND deleted = 0
        ORDER BY started_at DESC LIMIT 50`,
        [item.libraryID, item.itemKey],
      ),
    ]);
    const [selectionCount, searchCount] = await Promise.all([
      this.database.db.valueQueryAsync<number>(
        `SELECT SUM(selection_count) FROM item_totals
         WHERE library_id = ? AND item_key = ?`,
        [item.libraryID, item.itemKey],
      ),
      this.database.db.valueQueryAsync<number>(
        `SELECT SUM(search_count) FROM item_totals
         WHERE library_id = ? AND item_key = ?`,
        [item.libraryID, item.itemKey],
      ),
    ]);
    return {
      localDeviceID,
      item: totalRows?.length
        ? mapRecentItem(totalRows[0], item)
        : {
            ...item,
            foregroundSeconds: 0,
            effectiveSeconds: 0,
            noteEditingSeconds: 0,
            sessionCount: 0,
            annotationCount: 0,
          },
      daily: (dailyRows ?? [])
        .map((row) => mapDaily(row as Record<string, unknown>))
        .toReversed(),
      sessions: (sessionRows ?? []).map((row) => {
        const values = row as Record<string, unknown>;
        return {
          id: String(values.id),
          deviceID: String(values.device_id),
          startedAt: Number(values.started_at),
          endedAt:
            values.ended_at === null || values.ended_at === undefined
              ? undefined
              : Number(values.ended_at),
          foregroundSeconds: Number(values.foreground_seconds),
          effectiveSeconds: Number(values.effective_seconds),
          noteEditingSeconds: Number(values.note_editing_seconds ?? 0),
          annotationCount: Number(values.annotation_count),
          excluded: Number(values.excluded) === 1,
        };
      }),
      selectionCount: Number(selectionCount ?? 0),
      searchCount: Number(searchCount ?? 0),
    };
  }
}

function mapDaily(values: Record<string, unknown>): DailyReadingPoint {
  return {
    date: String(values.local_date),
    foregroundSeconds: Number(values.foreground_seconds),
    effectiveSeconds: Number(values.effective_seconds),
    noteEditingSeconds: Number(values.note_editing_seconds ?? 0),
    sessionCount: Number(values.session_count),
  };
}

function mapRecentItem(
  row: _ZoteroTypes.anyObj,
  source?: Pick<RecentReadingItem, "attachmentKey" | "title">,
): RecentReadingItem {
  const values = row as Record<string, unknown>;
  return {
    libraryID: Number(values.library_id),
    itemKey: String(values.item_key),
    attachmentKey: source?.attachmentKey ?? String(values.attachment_key),
    title: source?.title ?? String(values.title_snapshot || ""),
    foregroundSeconds: Number(values.foreground_seconds),
    effectiveSeconds: Number(values.effective_seconds),
    noteEditingSeconds: Number(values.note_editing_seconds ?? 0),
    sessionCount: Number(values.session_count),
    annotationCount: Number(values.annotation_count),
    lastReadAt: Number(values.last_read_at),
  };
}

function startOfLocalDay(timestamp: number): number {
  const date = new Date(timestamp);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function localDateFor(timestamp: number): string {
  const date = new Date(timestamp);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function normalizeRange(
  range: number | { startDate: string; endDate: string },
  now: number,
): {
  startDate: string;
  endDate: string;
  cutoff: number;
  endExclusive: number;
  days: number;
} {
  if (typeof range === "number") {
    const days = Math.min(366, Math.max(1, Math.floor(range)));
    const end = new Date(now);
    const endExclusiveDate = new Date(end);
    endExclusiveDate.setHours(0, 0, 0, 0);
    endExclusiveDate.setDate(endExclusiveDate.getDate() + 1);
    const start = new Date(endExclusiveDate);
    start.setDate(start.getDate() - days);
    return {
      startDate: localDateFor(start.getTime()),
      endDate: localDateFor(end.getTime()),
      cutoff: start.getTime(),
      endExclusive: endExclusiveDate.getTime(),
      days,
    };
  }
  const start = parseLocalDate(range.startDate);
  const end = parseLocalDate(range.endDate);
  const startTime = Math.min(start, end);
  const endTime = Math.max(start, end);
  const endExclusiveDate = new Date(endTime);
  endExclusiveDate.setDate(endExclusiveDate.getDate() + 1);
  const limitedStartTime = Math.max(
    startTime,
    endExclusiveDate.getTime() - 366 * 86400000,
  );
  const days = Math.min(
    366,
    Math.max(
      1,
      Math.round((endExclusiveDate.getTime() - limitedStartTime) / 86400000),
    ),
  );
  return {
    startDate: localDateFor(limitedStartTime),
    endDate: localDateFor(endTime),
    cutoff: limitedStartTime,
    endExclusive: endExclusiveDate.getTime(),
    days,
  };
}

function parseLocalDate(value: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return startOfLocalDay(Date.now());
  const date = new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
  );
  return startOfLocalDay(date.getTime());
}
