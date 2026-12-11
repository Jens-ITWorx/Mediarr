import type { Db } from "@mediarr/database";
import type { ImportPolicy } from "@mediarr/storage";

/**
 * Free space every library import must leave on the target filesystem (the *arr "minimum free
 * space when importing"). Unset means the *arr default of 100 MiB, never "no floor": an import that
 * fills a disk to the last byte breaks every other writer on it. Imports read the floor
 * synchronously, so the runtime keeps the stored value in memory and refreshes it after a change.
 */
export const IMPORT_MIN_FREE_SETTING = "import.minFreeBytes";
export const DEFAULT_IMPORT_MIN_FREE_BYTES = 100 * 1024 ** 2;
/** 10 TiB: far above any real floor, low enough that a typo cannot block every import silently. */
export const MAX_IMPORT_MIN_FREE_BYTES = 10 * 1024 ** 4;

let current = DEFAULT_IMPORT_MIN_FREE_BYTES;

/** A stored value that is not a whole number of bytes in range reads as unset (the default). */
export function parseImportMinFree(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined || !/^\d{1,16}$/.test(raw)) return null;
  const bytes = Number(raw);
  return Number.isSafeInteger(bytes) && bytes <= MAX_IMPORT_MIN_FREE_BYTES ? bytes : null;
}

export async function readImportMinFree(db: Db): Promise<number | null> {
  const row = await db.selectFrom("app_settings").select("value")
    .where("key", "=", IMPORT_MIN_FREE_SETTING).executeTakeFirst();
  return parseImportMinFree(row?.value);
}

/** Loads the stored floor into the value imports use; returns the floor now in force. */
export async function refreshImportFloor(db: Db): Promise<number> {
  current = (await readImportMinFree(db)) ?? DEFAULT_IMPORT_MIN_FREE_BYTES;
  return current;
}

export const importFloorBytes = (): number => current;

/** The policy with the live floor: every read of `minFreeBytes` (and every spread) sees the current value. */
export function withImportFloor<T extends Omit<ImportPolicy, "minFreeBytes">>(base: T): T & { readonly minFreeBytes: number } {
  return Object.defineProperty({ ...base }, "minFreeBytes", { enumerable: true, get: importFloorBytes }) as T & { readonly minFreeBytes: number };
}
