import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { type Db } from "@mediarr/database";
import {
  getLibraryMetadata,
  LibraryMetadataError,
  MANUAL_PROVIDER,
  MetadataRepository,
  saveLibraryMetadata,
} from "@mediarr/domain";
import { z } from "zod";

/**
 * OM029 — resolve a book's metadata conflicts per field. Each choice names the value the operator
 * saw (compare-and-set), and either keeps the current value or takes one provider's candidate.
 * Either way the chosen value is saved as a manual, locked value through the existing metadata
 * writers (Work title/year through the reviewed library-metadata transaction), and the field's
 * candidates are cleared because the conflict is decided. Nothing outside metadata changes.
 */
const fieldName = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z][A-Za-z0-9_.-]*$/);

export const bookMetadataConflictBody = z
  .object({
    resolutions: z
      .array(
        z.union([
          z.object({ field: fieldName, expectedValue: z.unknown(), choice: z.literal("current") }).strict(),
          z
            .object({
              field: fieldName,
              expectedValue: z.unknown(),
              choice: z.literal("candidate"),
              provider: z.string().min(1).max(64),
            })
            .strict(),
        ])
      )
      .min(1)
      .max(20),
  })
  .strict();
export type BookMetadataConflictBody = z.infer<typeof bookMetadataConflictBody>;

function parseStored(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

const changed = () =>
  new AppError(
    ErrorCode.CONFLICT,
    applicationMessage("apiMessage.book_metadata_changed_reload_and_35f3957418"),
    409
  );

export async function resolveBookMetadataConflicts(
  db: Db,
  workId: string,
  body: BookMetadataConflictBody
): Promise<{ resolved: { field: string; choice: "current" | "candidate"; provider: string | null }[] }> {
  const work = await db
    .selectFrom("works")
    .select("identity_id")
    .where("identity_id", "=", workId)
    .executeTakeFirst();
  if (!work)
    throw new AppError(
      ErrorCode.NOT_FOUND,
      applicationMessage("apiMessage.work_not_found_c79672454d"),
      404
    );
  const fields = [...new Set(body.resolutions.map((resolution) => resolution.field))];
  if (fields.length !== body.resolutions.length) throw changed();
  // Validate every choice against the current evidence before writing anything.
  const plan: { field: string; value: unknown; choice: "current" | "candidate"; provider: string | null }[] = [];
  for (const resolution of body.resolutions) {
    const current = await db
      .selectFrom("metadata_fields")
      .select(["value"])
      .where("identity_id", "=", workId)
      .where("field", "=", resolution.field)
      .executeTakeFirst();
    if (!current) throw changed();
    if (JSON.stringify(parseStored(current.value)) !== JSON.stringify(resolution.expectedValue ?? null))
      throw changed();
    if (resolution.choice === "current") {
      plan.push({ field: resolution.field, value: parseStored(current.value), choice: "current", provider: null });
      continue;
    }
    const candidate = await db
      .selectFrom("metadata_field_candidates")
      .select(["value"])
      .where("identity_id", "=", workId)
      .where("field", "=", resolution.field)
      .where("source_provider", "=", resolution.provider)
      .executeTakeFirst();
    if (!candidate) throw changed();
    plan.push({
      field: resolution.field,
      value: parseStored(candidate.value),
      choice: "candidate",
      provider: resolution.provider,
    });
  }
  const resolved: { field: string; choice: "current" | "candidate"; provider: string | null }[] = [];
  try {
    for (const step of plan) {
      if (step.choice === "candidate" && (step.field === "title" || step.field === "year")) {
        const snapshot = await getLibraryMetadata(db, "book", workId);
        await saveLibraryMetadata(db, "book", workId, snapshot.revision, {
          [step.field]: step.value,
        } as { title?: string; year?: number | null });
      } else {
        await new MetadataRepository(db).setField(workId, step.field, step.value, {
          provider: MANUAL_PROVIDER,
        });
      }
      await db
        .deleteFrom("metadata_field_candidates")
        .where("identity_id", "=", workId)
        .where("field", "=", step.field)
        .execute();
      resolved.push({ field: step.field, choice: step.choice, provider: step.provider });
    }
  } catch (error) {
    if (error instanceof LibraryMetadataError)
      throw new AppError(
        error.statusCode === 404
          ? ErrorCode.NOT_FOUND
          : error.statusCode === 409
            ? ErrorCode.CONFLICT
            : ErrorCode.VALIDATION_FAILED,
        error.message,
        error.statusCode
      );
    throw error;
  }
  return { resolved };
}
