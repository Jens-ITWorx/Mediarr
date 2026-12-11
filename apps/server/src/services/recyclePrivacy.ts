import type { Db } from "@mediarr/database";
import {
  adultNotFound,
  isAdultFile,
  isPrivateCorrelation,
  mentionsAdultText,
} from "./adultScope.js";

/** Typed, durable recycle provenance. Unknown orphan provenance never becomes public by GC. */
export async function recyclePrivacyScope(
  db: Db,
  id: string,
  adultRoot: string | null
): Promise<"public" | "adult" | "unknown"> {
  if (await isPrivateCorrelation(db, id)) return "adult";
  const [item, intent, plan] = await Promise.all([
    db.selectFrom("recycle_items").selectAll().where("id", "=", id).executeTakeFirst(),
    db.selectFrom("recycle_intents").select("expected").where("id", "=", id).executeTakeFirst(),
    db.selectFrom("import_plans").select("plan").where("id", "=", id).executeTakeFirst(),
  ]);
  let expected: Record<string, unknown> | null = null;
  let retained: Record<string, unknown> | null = null;
  try {
    expected = intent ? JSON.parse(intent.expected) : null;
  } catch {
    return "unknown";
  }
  try {
    retained = plan ? JSON.parse(plan.plan) : null;
  } catch {
    return "unknown";
  }
  const witness = expected?.targetWitness as { fileAssetId?: string; domain?: string } | undefined;
  if (
    mentionsAdultText({ item, expected, retained }, adultRoot) ||
    witness?.domain === "adult-scene" ||
    (witness?.fileAssetId && (await isAdultFile(db, witness.fileAssetId))) ||
    expected?.privacyScope === "adult" ||
    (retained?.kind === "integrity-orphan-recycle" && retained.domain === "adult")
  )
    return "adult";
  if (expected?.privacyScope === "public") return "public";
  if (retained?.kind === "integrity-orphan-recycle")
    return Object.hasOwn(retained, "domain") &&
      (retained.domain === null ||
        (typeof retained.domain === "string" &&
          [
            "movie",
            "series",
            "music",
            "book",
            "books",
            "audiobook",
            "audiobooks",
            "comic",
            "comics",
            "manga",
            "game",
            "games",
            "video",
            "videos",
            "course",
            "courses",
            "podcast",
            "podcasts",
            "periodical",
            "periodicals",
            "creator",
          ].includes(retained.domain)))
      ? "public"
      : "unknown";
  return item?.reason === "integrity-orphan-remediation" ? "unknown" : "public";
}

/** Same predicate for list and exact selection; retained config text keeps legacy Adult filtering. */
export async function undoSelectionVisible(
  db: Db,
  selection: { kind: "config-change" | "recycle-item"; id: string },
  adultRoot: string | null,
  adultAllowed: boolean
): Promise<boolean> {
  if (selection.kind === "config-change") {
    const row = await db
      .selectFrom("config_changes")
      .selectAll()
      .where("id", "=", selection.id)
      .executeTakeFirst();
    return adultAllowed || !mentionsAdultText(row, adultRoot);
  }
  const scope = await recyclePrivacyScope(db, selection.id, adultRoot);
  return scope === "public" || (scope === "adult" && adultAllowed);
}

export async function assertUndoSelectionVisible(
  db: Db,
  selection: { kind: "config-change" | "recycle-item"; id: string },
  adultRoot: string | null,
  adultAllowed: boolean
): Promise<void> {
  if (!(await undoSelectionVisible(db, selection, adultRoot, adultAllowed))) throw adultNotFound();
}
