import { isPostgresDb, sql, type Db } from "@mediarr/database";

/** Unknown/corrupt sizes stay null in both inventory projection and global ordering. */
export function knownFileSize(db: Db, column: string) {
  const ref = sql.ref(column);
  const typed = isPostgresDb(db) ? sql`true` : sql`typeof(${ref}) in ('integer', 'real')`;
  return sql<number | null>`case when ${typed} and ${ref} >= 0
    and ${ref} <= cast(${Number.MAX_SAFE_INTEGER} as bigint) and ${ref} = cast(${ref} as bigint)
    then ${ref} else null end`;
}
