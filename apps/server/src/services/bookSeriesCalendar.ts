import { isPartialCalendarDate } from "@mediarr/contracts";
import { isPostgresDb, sql, type Db } from "@mediarr/database";

export interface BookSeriesAnnouncement {
  authorId: string;
  seriesName: string;
  seriesPosition: number;
  previousWorkId: string;
  dateSource: "googlebooks" | "openlibrary" | "manual";
  followPath: string;
}

/** Catalog projection only: no new provider lookup, invented date, series membership or follow. */
export async function bookSeriesCalendar(db: Db, start: string, end: string, today: string, now: Date) {
  // Match String.trim used by bookSeriesGroups, without case folding or inferred series aliases.
  const whitespace = "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
  const series = (column: string) => isPostgresDb(db) ? sql`btrim(${sql.ref(column)},${whitespace})` : sql`trim(${sql.ref(column)},${whitespace})`;
  // The same author + recorded series name is the namespace used by the existing Book Series UI.
  // A current indexed library claim proves that the household has an earlier part.
  const owned = sql`exists (select 1 from book_editions be
    join edition_format_assets ba on ba.edition_id=be.id
    join file_assets fa on fa.id=ba.file_asset_id
    join ownership_claims oc on oc.owner_kind='library' and oc.owner_ref=fa.id and oc.path=fa.path and oc.active=1
    join physical_files pf on pf.id=oc.physical_file_id and pf.device_id=fa.device_id and pf.inode=fa.inode and pf.size_bytes=fa.size_bytes
    where be.work_identity_id=p.identity_id and be.kind='ebook' and fa.missing_since is null
      and not exists (select 1 from adult_scenes ads join file_assets private_file on private_file.id=ads.file_asset_id
        where private_file.id=fa.id or (private_file.device_id=fa.device_id and private_file.inode=fa.inode)))`;
  const predecessor = sql`select p.identity_id from works p where p.author_identity_id=w.author_identity_id
    and ${series("p.series_name")}=${series("w.series_name")} and p.series_position < w.series_position and p.series_position>=0 and ${owned}
    order by p.series_position desc,p.identity_id limit 1`;
  const rows = await sql<{
    id: string; authorId: string; title: string; seriesName: string; seriesPosition: number; year: number | null;
    authorName: string; workMonitored: number; authorMonitored: number; value: string; provider: string; fetchedAt: string;
    previousWorkId: string | null;
  }>`select w.identity_id id,w.author_identity_id "authorId",w.title,w.series_name "seriesName",w.series_position "seriesPosition",
      w.first_published_year year,a.name "authorName",w.monitored "workMonitored",a.monitored "authorMonitored",
      mf.value,mf.source_provider provider,mf.fetched_at "fetchedAt",(${predecessor}) "previousWorkId"
    from works w join authors a on a.identity_id=w.author_identity_id
    join metadata_fields mf on mf.identity_id=w.identity_id and mf.field='publishDate'
    where mf.stale=0 and length(mf.value)=12 and mf.value>=${JSON.stringify(start > today ? start : today)} and mf.value<=${JSON.stringify(end)}
      and w.series_name is not null and w.series_position>=0
      and (mf.source_provider='manual' and mf.locked=1 or
        mf.source_provider in ('googlebooks','openlibrary') and exists(select 1 from external_aliases ea
          where ea.identity_id=w.identity_id and ea.provider=mf.source_provider and ea.confidence>=0.7))
      and not exists(select 1 from identity_conflicts ic where ic.status='open' and ic.provider=mf.source_provider
        and (ic.identity_a=w.identity_id or ic.identity_b=w.identity_id))
      and not exists(select 1 from works ambiguous where ambiguous.author_identity_id=w.author_identity_id
        and ${series("ambiguous.series_name")}=${series("w.series_name")} and ambiguous.series_position=w.series_position and ambiguous.identity_id<>w.identity_id)
      and not exists(select 1 from book_editions be join edition_format_assets ba on ba.edition_id=be.id
        join file_assets fa on fa.id=ba.file_asset_id where be.work_identity_id=w.identity_id and fa.missing_since is null)
      and exists(${predecessor})
    order by w.identity_id limit 501`.execute(db);
  const entries = rows.rows.slice(0, 500).flatMap(row => {
    let date: unknown;
    try { date = JSON.parse(row.value); } catch { return []; }
    const fetched = Date.parse(row.fetchedAt);
    if (!isPartialCalendarDate(date) || date.length !== 10 || !row.previousWorkId ||
        !Number.isFinite(fetched) || fetched > now.getTime() || !Number.isFinite(row.seriesPosition) || row.seriesPosition < 0 ||
        !row.seriesName.trim() || row.seriesName.length > 1000 || /\p{Cc}/u.test(row.seriesName) ||
        !Number.isSafeInteger(row.year) || row.year !== Number(date.slice(0, 4)) ||
        ![0, 1].includes(row.workMonitored) || ![0, 1].includes(row.authorMonitored) ||
        !["googlebooks", "openlibrary", "manual"].includes(row.provider)) return [];
    return [{ id: row.id, title: row.title, date, monitored: row.workMonitored === 1 && row.authorMonitored === 1,
      detail: `${row.authorName} · ${row.seriesName.trim()} ${row.seriesPosition}`, announcement: {
        authorId: row.authorId, seriesName: row.seriesName.trim(), seriesPosition: row.seriesPosition, previousWorkId: row.previousWorkId,
        dateSource: row.provider as BookSeriesAnnouncement["dateSource"], followPath: `/books/works/${encodeURIComponent(row.id)}/series-follow`,
      } satisfies BookSeriesAnnouncement }];
  });
  return { entries, incomplete: rows.rows.length > 500, coverage: "existing-catalog-full-date-only" as const };
}
