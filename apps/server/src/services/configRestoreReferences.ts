import { isPostgresDb, sql, type Db } from "@mediarr/database";
import type { SecretBox } from "@mediarr/config";
import { JOB_EFFECTS } from "../effects/jobEffects.js";
import type { RestoreTable } from "./configRestorePoints.js";

type Row = Record<string, string | number | null>;
export interface RestoreReferenceCell {
  table: RestoreTable;
  key: string;
  before: Row | null;
  after: Row | null;
}
export interface RestoreRemovalProof {
  state: "clear" | "referenced" | "unknown";
  inspectedRows: number;
  detail: string | null;
}
const PAGE = 256,
  MAX_ROWS = 20_000,
  MAX_BYTES = 16 * 1024 ** 2,
  MAX_CELL = 262144,
  MAX_NODES = 200_000;
const MANAGED = new Set<RestoreTable>([
  "quality_profiles",
  "custom_formats",
  "delay_profiles",
  "indexers",
  "download_clients",
  "app_settings",
  "language_profiles",
  "compat_tags",
  "release_restrictions",
  "representation_profiles",
]);
const CACHE_CASCADES = new Set([
  "download_client_path_checks",
  "download_client_throughput_samples",
]);
const keyColumn = (table: string) => (table === "app_settings" ? "key" : "id");
interface ForeignKey {
  source_schema: string;
  source_local: number;
  source_table: string;
  source_column: string;
  target_table: string;
  target_column: string | null;
  key_count: number;
  delete_action: string;
}
interface Direct {
  table: string;
  column: string;
  target: RestoreTable;
  filter?: ReturnType<typeof sql>;
}
const DIRECT: Direct[] = [
  ...["movies", "series", "creators"].map((table) => ({
    table,
    column: "representation_profile_id",
    target: "representation_profiles" as const,
  })),
  ...["music_representations", "music_rendition_desired_assignments"].map((table) => ({
    table,
    column: "profile_id",
    target: "representation_profiles" as const,
  })),
  { table: "resource_tags", column: "tag_id", target: "compat_tags" },
  { table: "subtitle_profile_assignments", column: "language_profile_id", target: "language_profiles" },
  {
    table: "release_restrictions",
    column: "scope_id",
    target: "compat_tags",
    filter: sql`scope_type='tag'`,
  },
  ...[
    "movie_representations",
    "episode_representations",
    "audiobook_editions",
    "audiobook_desired_assignments",
    "book_format_targets",
    "list_sources",
    "adult_scenes",
  ].map((table) => ({ table, column: "quality_profile_id", target: "quality_profiles" as const })),
  { table: "acquisition_delays", column: "profile_id", target: "quality_profiles" },
  { table: "quality_relaxations", column: "profile_id", target: "quality_profiles" },
  {
    table: "release_restrictions",
    column: "scope_id",
    target: "quality_profiles",
    filter: sql`scope_type='profile'`,
  },
  {
    table: "config_drafts",
    column: "target_id",
    target: "quality_profiles",
    filter: sql`kind='quality-profile' and state='draft'`,
  },
  { table: "grabs", column: "indexer_id", target: "indexers" },
  { table: "grabs", column: "download_client_id", target: "download_clients" },
  { table: "owned_torrents", column: "client_id", target: "download_clients" },
  { table: "torrent_retirements", column: "client_id", target: "download_clients" },
  { table: "held_grabs", column: "download_client_id", target: "download_clients" },
  { table: "download_adoption_batch_items", column: "client_id", target: "download_clients" },
];
// These records are retained, never erased or rewound. Their links alone cannot execute effects;
// every replay re-resolves current configuration. Only the two native CASCADE caches may disappear.
const INERT_COLUMNS = new Set([
  "decision_snapshots.profile_id",
  "release_strikes.indexer_id",
  "indexer_events.indexer_id",
  "download_client_health.client_id",
  "download_client_observed_jobs.client_id",
  "download_client_path_checks.client_id",
  "download_client_throughput_samples.client_id",
]);
const OTHER_PROFILE_NAMESPACE = new Set([
  "music_representations.profile_id",
  "music_rendition_desired_assignments.profile_id",
]);
const CREDENTIAL_FIELDS = new Set([
  "apiKey",
  "api_key",
  "password",
  "token",
  "secret",
  "accessToken",
  "refreshToken",
  "clientSecret",
  "proxySecret",
  "cookie",
  "vpnProbeToken",
  "consumerKey",
  "consumerSecret",
  "oauthToken",
  "oauthTokenSecret",
  "authorization",
  "authHeader",
  "privateKey",
  "private_key",
]);
class Refusal extends Error {
  constructor(
    readonly state: "referenced" | "unknown",
    detail: string
  ) {
    super(detail);
  }
}
function refuse(detail: string): never {
  throw new Refusal("referenced", detail);
}
function unknown(detail: string): never {
  throw new Refusal("unknown", detail);
}

/** Real schema metadata, not a hand-maintained approximation of native FK deletion behavior.
 * https://www.postgresql.org/docs/17/catalog-pg-constraint.html
 * https://www.sqlite.org/pragma.html#pragma_functions
 */
async function foreignKeys(db: Db, targets: string[]): Promise<ForeignKey[]> {
  if (isPostgresDb(db))
    return (
      await sql<ForeignKey>`select ns.nspname source_schema,case when ns.nspname=current_schema() then 1 else 0 end source_local,child.relname source_table,ca.attname source_column,parent.relname target_table,pa.attname target_column,cardinality(c.conkey) key_count,c.confdeltype delete_action
    from pg_constraint c join pg_class parent on parent.oid=c.confrelid join pg_namespace pns on pns.oid=parent.relnamespace
    join pg_class child on child.oid=c.conrelid join pg_namespace ns on ns.oid=child.relnamespace
    join pg_attribute ca on ca.attrelid=child.oid and ca.attnum=c.conkey[1] join pg_attribute pa on pa.attrelid=parent.oid and pa.attnum=c.confkey[1]
    where c.contype='f' and pns.nspname=current_schema() and parent.relname in (${sql.join(targets)}) order by parent.relname,ns.nspname,child.relname,c.oid limit 257`.execute(
        db
      )
    ).rows;
  return (
    await sql<ForeignKey>`select 'main' source_schema,1 source_local,m.name source_table,f."from" source_column,f."table" target_table,f."to" target_column,
    (select count(*) from pragma_foreign_key_list(m.name) grouped where grouped.id=f.id) key_count,f.on_delete delete_action
    from sqlite_schema m join pragma_foreign_key_list(m.name) f where m.type='table' and f."table" in (${sql.join(targets)}) order by f."table",m.name,f.id,f.seq limit 257`.execute(
      db
    )
  ).rows;
}
interface Source {
  table: string;
  key: string;
  tie?: string;
  columns: string[];
  json?: boolean;
  filter?: ReturnType<typeof sql>;
}
const SOURCES: Source[] = [
  { table: "monitorable_sources", key: "id", columns: ["policy"], json: true },
  {
    table: "app_settings",
    key: "key",
    columns: ["value"],
    // Internal native CAS nonces are retained, but contain no executable configuration reference.
    filter: sql`key not like 'post-import.source/%' and key not like 'post-import.dispatched/%' and key not like 'subtitles.profile.revision:%' and key not like 'download.move.receipt/%'`,
  },
  { table: "representation_profiles", key: "id", columns: ["slots"], json: true },
  { table: "integrations", key: "id", columns: ["settings"], json: true },
  { table: "notification_targets", key: "id", columns: ["settings"], json: true },
  { table: "subtitle_providers", key: "id", columns: ["settings"], json: true },
  { table: "indexers", key: "id", columns: ["settings"], json: true },
  { table: "download_clients", key: "id", columns: ["settings"], json: true },
  { table: "list_sources", key: "id", columns: ["filters", "tags"], json: true },
  { table: "delay_profiles", key: "id", columns: ["tag_ids"] },
  { table: "release_restrictions", key: "id", columns: ["scope_type", "scope_id", "alternatives"] },
  {
    table: "jobs",
    key: "id",
    columns: ["type", "payload"],
    json: true,
    filter: sql`status <> 'succeeded'`,
  },
  {
    table: "import_plans",
    key: "id",
    columns: ["plan"],
    json: true,
    filter: sql`status not in ('completed','cancelled')`,
  },
  {
    table: "config_drafts",
    key: "id",
    columns: ["payload"],
    json: true,
    filter: sql`state='draft'`,
  },
  {
    table: "config_changes",
    key: "id",
    columns: ["before", "after"],
    json: true,
    filter: sql`status='planned'`,
  },
];

/** Complete native proof for this bounded, prospective restore. This is NOT a general delete API.
 * Inert history stays intact; ambiguous schemas, opaque live intent and exhausted budgets hold.
 */
export async function proveCreatedConfigurationRemovals(
  db: Db,
  cells: readonly RestoreReferenceCell[],
  options: { lock?: boolean; cipher?: SecretBox } = {}
): Promise<RestoreRemovalProof> {
  const removals = cells.filter((cell) => cell.before === null && cell.after !== null);
  if (!removals.length) return { state: "clear", inspectedRows: 0, detail: null };
  const overlay = new Map(cells.map((cell) => [`${cell.table}:${cell.key}`, cell.before]));
  const targets = new Map<RestoreTable, Set<string>>();
  const names = new Set<string>(),
    ids = new Set<string>();
  for (const cell of removals) {
    const set = targets.get(cell.table) ?? new Set<string>();
    set.add(cell.key);
    targets.set(cell.table, set);
    if (cell.table !== "compat_tags") ids.add(cell.key);
    if (typeof cell.after!.name === "string") names.add(cell.after!.name);
  }
  let inspectedRows = 0,
    bytes = 0,
    nodes = 0;
  const tagIds = targets.get("compat_tags") ?? new Set<string>();
  const budget = (row: unknown) => {
    inspectedRows++;
    bytes += Buffer.byteLength(JSON.stringify(row));
    if (inspectedRows > MAX_ROWS || bytes > MAX_BYTES) unknown("reference-budget");
  };
  const substituted = (
    table: string,
    key: string,
    row: Record<string, unknown>
  ): Record<string, unknown> | null => {
    const id = `${table}:${key}`;
    return overlay.has(id) ? overlay.get(id)! : row;
  };
  const matches = (value: string, includeNames = false) => {
    for (const id of ids) if (value === id || value.includes(id)) return true;
    return includeNames && names.has(value);
  };
  const credentials = (source: Source, rowKey: string, field: string) =>
    ([
      "indexers",
      "download_clients",
      "integrations",
      "notification_targets",
      "subtitle_providers",
    ].includes(source.table) &&
      CREDENTIAL_FIELDS.has(field)) ||
    (source.table === "app_settings" &&
      ["backup.offsite.settings", "operations.completionWebhook"].includes(rowKey) &&
      field === "credentials");
  const walk = (
    value: unknown,
    source: Source,
    rowKey: string,
    includeNames = false,
    depth = 0,
    tagContext = false
  ): void => {
    nodes++;
    if (nodes > MAX_NODES || depth > 24) unknown("reference-node-budget");
    if (
      tagContext &&
      (typeof value === "number" || typeof value === "string") &&
      tagIds.has(String(value))
    )
      refuse(`tag-json:${source.table}`);
    if (typeof value === "string") {
      if (matches(value, includeNames)) refuse(`json:${source.table}`);
      if (value.startsWith("enc:v1:")) {
        if (!options.cipher) unknown(`encrypted-reference:${source.table}`);
        let opened: string;
        try {
          opened = options.cipher.decrypt(value);
        } catch {
          return unknown(`encrypted-reference:${source.table}`);
        }
        walk(opened, source, rowKey, includeNames, depth + 1, tagContext);
        return;
      }
      const trimmed = value.trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        let decoded: unknown;
        try {
          decoded = JSON.parse(value);
        } catch {
          return;
        }
        walk(decoded, source, rowKey, includeNames, depth + 1, tagContext);
      }
      // Native cursors/tickets are base64url JSON; inspect them without treating arbitrary secrets
      // as new reference formats. Binary/compressed native intent is deliberately unsupported.
      else if (
        source.table === "jobs" &&
        /^[A-Za-z0-9_-]{12,}$/.test(value) &&
        value.length <= MAX_CELL
      ) {
        const decoded = Buffer.from(value, "base64url").toString("utf8").trim();
        if (decoded.startsWith("{") || decoded.startsWith("[")) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(decoded);
          } catch {
            return unknown("opaque-job-cursor");
          }
          walk(parsed, source, rowKey, includeNames, depth + 1, tagContext);
        }
      }
    } else if (Array.isArray(value))
      for (const entry of value) walk(entry, source, rowKey, includeNames, depth + 1, tagContext);
    else if (value && typeof value === "object") {
      const obj = value as Record<string, unknown>;
      if (obj.type === "tag" && tagIds.has(String(obj.id))) refuse(`tag-scope:${source.table}`);
      for (const [key, entry] of Object.entries(value)) {
        if (matches(key)) refuse(`json-key:${source.table}`);
        if (!credentials(source, rowKey, key))
          walk(
            entry,
            source,
            rowKey,
            includeNames,
            depth + 1,
            tagContext || ["tags", "tagIds", "tag_ids", "tagId", "tag_id"].includes(key)
          );
      }
    }
  };
  const scan = async (
    source: Source,
    inspect: (row: Record<string, unknown>, key: string) => void
  ) => {
    let after = "",
      afterTie = "";
    while (true) {
      const result = await sql<
        Record<string, unknown>
      >`select ${sql.ref(source.key)} as __key${source.tie ? sql`,${sql.ref(source.tie)} as __tie` : sql``},case when ${sql.join(
        source.columns.map((column) => sql`length(${sql.ref(column)}) > ${MAX_CELL}`),
        sql` or `
      )} then 1 else 0 end as __oversized,${sql.join(source.columns.map((column) => sql`case when ${sql.ref(column)} is null or length(${sql.ref(column)}) <= ${MAX_CELL} then ${sql.ref(column)} else null end as ${sql.ref(column)}`))}
        from ${sql.table(source.table)} where (${sql.ref(source.key)}>${after}${source.tie ? sql` or (${sql.ref(source.key)}=${after} and ${sql.ref(source.tie)}>${afterTie})` : sql``}) and ${source.filter ?? sql`1=1`} order by ${sql.ref(source.key)}${source.tie ? sql`,${sql.ref(source.tie)}` : sql``} limit ${PAGE}`.execute(
        db
      );
      for (const raw of result.rows) {
        budget(raw);
        const key = String(raw.__key),
          row = substituted(source.table, key, raw);
        if (row) {
          if (Number(row.__oversized) === 1) unknown(`reference-cell-budget:${source.table}`);
          inspect(row, key);
        }
      }
      if (result.rows.length < PAGE) break;
      after = String(result.rows.at(-1)!.__key);
      afterTie = String(result.rows.at(-1)!.__tie ?? "");
    }
  };
  try {
    const catalogTargets = [
      ...targets.keys(),
      ...(targets.has("download_clients") ? [...CACHE_CASCADES] : []),
    ];
    const foreign = await foreignKeys(db, catalogTargets);
    if (
      foreign.length > 256 ||
      foreign.some(
        (fk) => Number(fk.key_count) !== 1 || !fk.target_column || Number(fk.source_local) !== 1
      )
    )
      unknown("unsupported-native-foreign-key");
    const sourceTables = new Set([
      ...targets.keys(),
      ...DIRECT.filter((item) => targets.has(item.target)).map((item) => item.table),
      ...SOURCES.map((source) => source.table),
      ...foreign.map((fk) => fk.source_table),
      "quality_profiles",
      "movies",
      "series",
      "metadata_fields",
      "metadata_field_candidates",
    ]);
    if (targets.has("custom_formats")) sourceTables.add("quality_profiles");
    if (options.lock && isPostgresDb(db)) {
      if (!db.isTransaction) unknown("owning-reference-transaction-required");
      for (const table of [...sourceTables].sort())
        await sql`lock table ${sql.table(table)} in share mode nowait`.execute(db);
    }
    if (isPostgresDb(db)) {
      const unsafe =
        await sql`select c.relname from pg_class c join pg_namespace ns on ns.oid=c.relnamespace where ns.nspname=current_schema() and c.relname in (${sql.join([...sourceTables])}) and c.relrowsecurity limit 1`.execute(
          db
        );
      if (unsafe.rows.length) unknown("row-security-reference-scope");
    }
    const triggerTables = [
      ...targets.keys(),
      ...(targets.has("download_clients") ? [...CACHE_CASCADES] : []),
    ];
    const triggers = isPostgresDb(db)
      ? await sql`select t.oid from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace ns on ns.oid=c.relnamespace where not t.tgisinternal and ns.nspname=current_schema() and c.relname in (${sql.join(triggerTables)}) limit 1`.execute(
          db
        )
      : await sql`select name from sqlite_schema where type='trigger' and tbl_name in (${sql.join(triggerTables)}) limit 1`.execute(
          db
        );
    if (triggers.rows.length) unknown("custom-delete-trigger");
    for (const cell of removals.filter(
      (cell) => cell.table === "representation_profiles" && cell.after?.is_default === 1
    )) {
      const replacement = cells.some(
        (other) =>
          other.table === "representation_profiles" &&
          other.before?.domain === cell.after!.domain &&
          other.before?.is_default === 1
      );
      if (!replacement) refuse("default-role:representation_profiles");
    }
    for (const fk of foreign) {
      if (CACHE_CASCADES.has(fk.target_table)) unknown("cache-has-transitive-reference");
      const removed = removals.filter((cell) => cell.table === fk.target_table),
        values = [...new Set(removed.map((cell) => cell.after![fk.target_column!]))];
      if (!values.length || values.some((value) => value === undefined || value === null))
        unknown("unsupported-native-reference-key");
      if (fk.target_table === "download_clients" && CACHE_CASCADES.has(fk.source_table)) {
        if (
          !["CASCADE", "c"].includes(fk.delete_action) ||
          fk.source_column !== "client_id" ||
          fk.target_column !== "id"
        )
          unknown("changed-client-cache-contract");
        continue;
      }
      const managedChild = MANAGED.has(fk.source_table as RestoreTable);
      const result = await sql<
        Record<string, unknown>
      >`select ${sql.ref(fk.source_column)} as __reference${managedChild ? sql`,${sql.ref(keyColumn(fk.source_table))} as __key` : sql``} from ${sql.table(fk.source_table)} where ${sql.ref(fk.source_column)} in (${sql.join(values)}) limit ${managedChild ? MAX_ROWS + 1 : 1}`.execute(
        db
      );
      for (const row of result.rows) {
        budget(row);
        const current = managedChild
          ? substituted(fk.source_table, String(row.__key), { [fk.source_column]: row.__reference })
          : row;
        if (
          current &&
          values.includes((current[fk.source_column] ?? current.__reference) as string)
        )
          refuse(`native-fk:${fk.source_table}`);
      }
    }
    // Discover new reference-shaped native columns instead of silently ignoring future schemas.
    const columns = isPostgresDb(db)
      ? (
          await sql<{
            table_name: string;
            column_name: string;
          }>`select c.relname table_name,a.attname column_name from pg_class c join pg_namespace ns on ns.oid=c.relnamespace join pg_attribute a on a.attrelid=c.oid where ns.nspname=current_schema() and c.relkind in ('r','p') and a.attnum>0 and not a.attisdropped and a.attname in ('quality_profile_id','profile_id','client_id','download_client_id','indexer_id','custom_format_id','delay_profile_id','language_profile_id','subtitle_profile_id','tag_id','release_restriction_id','representation_profile_id') limit 257`.execute(
            db
          )
        ).rows
      : (
          await sql<{
            table_name: string;
            column_name: string;
          }>`select m.name table_name,p.name column_name from sqlite_schema m join pragma_table_info(m.name) p where m.type='table' and p.name in ('quality_profile_id','profile_id','client_id','download_client_id','indexer_id','custom_format_id','delay_profile_id','language_profile_id','subtitle_profile_id','tag_id','release_restriction_id','representation_profile_id') limit 257`.execute(
            db
          )
        ).rows;
    if (columns.length > 256) unknown("reference-schema-budget");
    for (const column of columns) {
      const ref = `${column.table_name}.${column.column_name}`,
        target = (
          {
            quality_profile_id: "quality_profiles",
            profile_id: targets.has("quality_profiles")
              ? "quality_profiles"
              : targets.has("representation_profiles")
                ? "representation_profiles"
                : "quality_profiles",
            client_id: "download_clients",
            download_client_id: "download_clients",
            indexer_id: "indexers",
            custom_format_id: "custom_formats",
            language_profile_id: "language_profiles",
            subtitle_profile_id: "language_profiles",
            tag_id: "compat_tags",
            release_restriction_id: "release_restrictions",
            representation_profile_id: "representation_profiles",
            delay_profile_id: "delay_profiles",
          } as Record<string, RestoreTable>
        )[column.column_name];
      if (
        !target ||
        !targets.has(target) ||
        INERT_COLUMNS.has(ref) ||
        OTHER_PROFILE_NAMESPACE.has(ref) ||
        DIRECT.some(
          (item) => item.table === column.table_name && item.column === column.column_name
        ) ||
        foreign.some(
          (fk) =>
            fk.source_table === column.table_name &&
            fk.source_column === column.column_name &&
            fk.target_table === target
        )
      )
        continue;
      unknown(`unclassified-reference-column:${ref}`);
    }
    for (const direct of DIRECT) {
      const values = [...(targets.get(direct.target) ?? [])];
      if (!values.length) continue;
      const found =
        await sql`select ${sql.ref(direct.column)} from ${sql.table(direct.table)} where ${sql.ref(direct.column)} in (${sql.join(values)}) and ${direct.filter ?? sql`1=1`} limit 1`.execute(
          db
        );
      if (found.rows.length) refuse(`native-binding:${direct.table}`);
    }
    for (const table of ["quality_profiles", "delay_profiles", "language_profiles"] as const)
      if (targets.has(table)) {
        let active: string | undefined;
        if (table === "delay_profiles") {
          const stored = (
            await db
              .selectFrom("app_settings")
              .select("value")
              .where("key", "=", "delay.activeProfileId")
              .executeTakeFirst()
          )?.value;
          active = substituted("app_settings", "delay.activeProfileId", { value: stored })
            ?.value as string | undefined;
        }
        const first = await sql<{
          id: string;
          created_at: string;
        }>`select id,created_at from ${sql.table(table)} order by created_at,id limit 1`.execute(
          db
        );
        for (const cell of removals.filter((cell) => cell.table === table))
          if (
            active
              ? cell.key === active
              : table === "quality_profiles"
                ? cell.after!.created_at === first.rows[0]?.created_at
                : cell.key === first.rows[0]?.id
          )
            refuse(`default-role:${table}`);
      }
    // Current score maps support native IDs and the historical exact-name alias; no normalization
    // or a coincident title is allowed to invent another reference identity.
    if (targets.has("custom_formats")) {
      const references = new Set(
        removals
          .filter((cell) => cell.table === "custom_formats")
          .flatMap((cell) => [cell.key, String(cell.after!.name)])
      );
      await scan(
        { table: "quality_profiles", key: "id", columns: ["format_scores"], json: true },
        (row) => {
          if (typeof row.format_scores !== "string") unknown("opaque-format-scores");
          let scores: unknown;
          try {
            scores = JSON.parse(row.format_scores);
          } catch {
            return unknown("opaque-format-scores");
          }
          if (!scores || typeof scores !== "object" || Array.isArray(scores))
            unknown("opaque-format-scores");
          if (Object.keys(scores).some((key) => references.has(key)))
            refuse("profile-format-score");
        }
      );
    }
    for (const source of SOURCES)
      await scan(source, (row, key) => {
        if (matches(key)) refuse(`setting-key:${source.table}`);
        if (
          source.table === "jobs" &&
          (typeof row.type !== "string" || !Object.hasOwn(JOB_EFFECTS, row.type))
        )
          unknown("unclassified-live-job");
        for (const column of source.columns.filter((column) => column !== "type")) {
          const value = row[column];
          if (source.table === "delay_profiles" && column === "tag_ids" && value === null) continue;
          if (source.table === "release_restrictions") {
            if (column === "scope_type") continue;
            if (column === "scope_id" && value === null) continue;
            if (column === "scope_id" && row.scope_type === "tag" && tagIds.has(String(value)))
              refuse("restriction-tag-scope");
          }
          if (value === null || value === undefined) unknown(`opaque-reference:${source.table}`);
          if (typeof value !== "string") unknown(`opaque-reference:${source.table}`);
          if (source.json) {
            let parsed: unknown;
            try {
              parsed = JSON.parse(value);
            } catch {
              return unknown(`opaque-reference:${source.table}`);
            }
            walk(
              parsed,
              source,
              key,
              source.table === "jobs",
              0,
              source.table === "list_sources" && column === "tags"
            );
          } else if (source.table === "app_settings" && key.startsWith("naming.")) {
            if (matches(value)) refuse("literal-setting-reference");
          } else {
            const trimmed = value.trim();
            if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
              let parsed: unknown;
              try {
                parsed = JSON.parse(value);
              } catch {
                return unknown(`opaque-reference:${source.table}`);
              }
              walk(
                parsed,
                source,
                key,
                false,
                0,
                source.table === "delay_profiles" && column === "tag_ids"
              );
            } else walk(value, source, key);
          }
        }
      });
    // Legacy Movie policy is an ID; Series additionally accepts only these native options. Scan
    // only non-null non-ID policies, so a large canonical library is not a global row-transfer cap.
    if (targets.has("quality_profiles")) {
      for (const table of ["movies", "series"] as const) {
        const found =
          await sql`select identity_id from ${sql.table(table)} where monitor_policy in (${sql.join([...targets.get("quality_profiles")!])}) limit 1`.execute(
            db
          );
        if (found.rows.length) refuse(`legacy-policy:${table}`);
        await scan(
          {
            table,
            key: "identity_id",
            columns: ["monitor_policy"],
            filter: sql`monitor_policy is not null and not exists(select 1 from quality_profiles p where p.id=${sql.ref(`${table}.monitor_policy`)})`,
          },
          (row) => {
            if (table === "movies") unknown("opaque-legacy-movie-policy");
            if (typeof row.monitor_policy !== "string") unknown("opaque-legacy-series-policy");
            let value: unknown;
            try {
              value = JSON.parse(row.monitor_policy);
            } catch {
              return unknown("opaque-legacy-series-policy");
            }
            if (
              !value ||
              typeof value !== "object" ||
              Array.isArray(value) ||
              Object.keys(value).some(
                (key) => !["seriesType", "monitorMode", "monitorSpecials"].includes(key)
              )
            )
              unknown("opaque-legacy-series-policy");
            walk(value, { table, key: "identity_id", columns: [] }, "");
          }
        );
      }
    }
    for (const table of ["metadata_fields", "metadata_field_candidates"] as const)
      await scan(
        {
          table,
          key: table === "metadata_fields" ? "identity_id" : "id",
          ...(table === "metadata_fields" ? { tie: "field" } : {}),
          columns: ["value"],
          json: true,
          filter: sql`field like 'importList:%'`,
        },
        (row, key) => {
          if (typeof row.value !== "string") unknown("opaque-list-selection");
          let value: unknown;
          try {
            value = JSON.parse(row.value);
          } catch {
            return unknown("opaque-list-selection");
          }
          walk(value, { table, key: "id", columns: [] }, key);
        }
      );
    return { state: "clear", inspectedRows, detail: null };
  } catch (error) {
    return {
      state: error instanceof Refusal ? error.state : "unknown",
      inspectedRows,
      detail: error instanceof Refusal ? error.message : "reference-query-unavailable",
    };
  }
}
