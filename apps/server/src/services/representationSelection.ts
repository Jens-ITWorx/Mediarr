import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import {
  RepresentationAssignmentError,
  validateRepresentationAssignment,
  type RepresentationProfileView,
} from "@mediarr/domain";

export const representationSelectionFields = {
  representationProfileId: z.string().uuid().nullable().optional(),
  expectedRepresentationProfileUpdatedAt: z.string().min(1).max(64).optional(),
};

export interface RepresentationSelection {
  representationProfileId?: string | null | undefined;
  expectedRepresentationProfileUpdatedAt?: string | undefined;
}

export function hasReviewedRepresentationSelection(body: RepresentationSelection): boolean {
  return !body.representationProfileId || body.expectedRepresentationProfileUpdatedAt !== undefined;
}

/** Only known configuration failures become client errors; unexpected DB failures remain internal. */
export function representationSelectionError(error: unknown): never {
  if (error instanceof RepresentationAssignmentError) {
    throw new AppError(
      error.statusCode === 409 ? ErrorCode.CONFLICT : ErrorCode.VALIDATION_FAILED,
      error.message,
      error.statusCode
    );
  }
  throw error;
}

export async function validateReviewedRepresentationSelection(
  db: Db,
  domain: "movie" | "series",
  body: RepresentationSelection
): Promise<RepresentationProfileView | null> {
  try {
    // Inheritance follows the current default at commit; it never pins the preview's old UUID.
    const selectedId =
      body.representationProfileId ??
      (
        await db
          .selectFrom("representation_profiles")
          .select("id")
          .where("domain", "=", domain)
          .where("is_default", "=", 1)
          .executeTakeFirst()
      )?.id ??
      null;
    return await validateRepresentationAssignment(
      db,
      domain,
      selectedId,
      body.representationProfileId ? body.expectedRepresentationProfileUpdatedAt : undefined
    );
  } catch (error) {
    representationSelectionError(error);
  }
}
