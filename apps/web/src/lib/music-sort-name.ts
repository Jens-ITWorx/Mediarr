export interface MusicSortNameChange {
  expectedSortName: string;
  sortName: string;
}

export type MusicSortNameAccess =
  | { allowed: true }
  | {
      allowed: false;
      reason:
        | "session-unknown"
        | "admin-required"
        | "observe-unknown"
        | "observe-active"
        | "detail-unknown"
        | "sort-name-unknown";
    };

export interface MusicSortNameAccessInput {
  sessionReady: boolean;
  isAdmin: boolean;
  observeReady: boolean;
  observe: unknown;
  detailReady: boolean;
  sortNameKnown: boolean;
}

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;

export function resolveMusicSortName(value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  if (value.length > 300 || CONTROL_CHARACTERS.test(value)) return null;
  return value;
}

export function createMusicSortNameChange(
  current: unknown,
  draft: unknown
): MusicSortNameChange | null {
  const expectedSortName = resolveMusicSortName(current);
  if (expectedSortName === null || typeof draft !== "string") return null;
  if (draft.length > 300 || CONTROL_CHARACTERS.test(draft)) return null;
  const sortName = draft.trim();
  if (sortName.length === 0 || sortName.length > 300 || sortName === expectedSortName) return null;
  return { expectedSortName, sortName };
}

export function musicSortNameAccess(input: MusicSortNameAccessInput): MusicSortNameAccess {
  if (!input.sessionReady) return { allowed: false, reason: "session-unknown" };
  if (!input.isAdmin) return { allowed: false, reason: "admin-required" };
  if (!input.observeReady || typeof input.observe !== "boolean") {
    return { allowed: false, reason: "observe-unknown" };
  }
  if (input.observe) return { allowed: false, reason: "observe-active" };
  if (!input.detailReady) return { allowed: false, reason: "detail-unknown" };
  if (!input.sortNameKnown) return { allowed: false, reason: "sort-name-unknown" };
  return { allowed: true };
}
