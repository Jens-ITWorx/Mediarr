export const AUDIOBOOK_IDENTITY_FIELDS = ["narrators", "language", "abridged"] as const;
export const MAX_AUDIOBOOK_IDENTITY_NARRATORS = 128;
export const MAX_AUDIOBOOK_NARRATOR_BYTES = 4096;
export const MAX_AUDIOBOOK_NARRATOR_EVIDENCE_BYTES = 32768;
export const MAX_AUDIOBOOK_IDENTITY_SIBLINGS = 128;
export const MAX_AUDIOBOOK_IDENTITY_SCAN_BYTES = 1_048_576;
const encoder = new TextEncoder();
export const audiobookIdentityBytes = (value: string) => encoder.encode(value).length;
export type AudiobookEditionIdentityChanges = Partial<{
  narrators: string[];
  language: string | null;
  abridged: boolean | null;
}>;
export const audiobookNarratorSetKey = (names: readonly string[]) =>
  JSON.stringify([...new Set(names.map((name) => name.trim().toLowerCase()))].sort());

export function validAudiobookIdentityNarrators(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_AUDIOBOOK_IDENTITY_NARRATORS &&
    value.every(
      (name) =>
        typeof name === "string" &&
        name.length > 0 &&
        name === name.trim() &&
        !/[\u0000-\u001f\u007f-\u009f]/.test(name) &&
        audiobookIdentityBytes(name) <= MAX_AUDIOBOOK_NARRATOR_BYTES &&
        audiobookIdentityBytes(name.toLowerCase()) <= MAX_AUDIOBOOK_NARRATOR_BYTES
    ) &&
    new Set(value.map((name: string) => name.toLowerCase())).size === value.length &&
    value.reduce(
      (sum: number, name: string) =>
        sum + audiobookIdentityBytes(name) + audiobookIdentityBytes(name.toLowerCase()),
      0
    ) <= MAX_AUDIOBOOK_NARRATOR_EVIDENCE_BYTES
  );
}
export function validAudiobookIdentityLanguage(value: unknown): value is string | null {
  return (
    value === null ||
    (typeof value === "string" &&
      value.length <= 35 &&
      /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,4}$/.test(value))
  );
}
export function parseAudiobookEditionIdentityChanges(
  value: unknown
): AudiobookEditionIdentityChanges | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>,
    keys = Object.keys(input);
  if (
    !keys.length ||
    keys.some((key) => !(AUDIOBOOK_IDENTITY_FIELDS as readonly string[]).includes(key))
  )
    return null;
  if (Object.hasOwn(input, "narrators") && !validAudiobookIdentityNarrators(input.narrators))
    return null;
  if (Object.hasOwn(input, "language") && !validAudiobookIdentityLanguage(input.language))
    return null;
  if (
    Object.hasOwn(input, "abridged") &&
    input.abridged !== null &&
    typeof input.abridged !== "boolean"
  )
    return null;
  return {
    ...(Object.hasOwn(input, "narrators") ? { narrators: [...(input.narrators as string[])] } : {}),
    ...(Object.hasOwn(input, "language") ? { language: input.language as string | null } : {}),
    ...(Object.hasOwn(input, "abridged") ? { abridged: input.abridged as boolean | null } : {}),
  };
}
