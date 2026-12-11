/**
 * OM029 — resolve a book's metadata conflicts per field: the current value and each provider's
 * candidate side by side, one choice per field, one Save. Only fields whose choice differs from
 * "keep as is, undecided" are sent; every choice carries the value the operator saw.
 */
export interface ConflictField {
  field: string;
  value: unknown;
  sourceProvider: string;
  candidates: { value: unknown; sourceProvider: string }[];
}

/** "current" keeps the current value; otherwise the provider whose candidate wins. */
export type ConflictChoice = { kind: "current" } | { kind: "candidate"; provider: string };

export type ConflictResolution =
  | { field: string; expectedValue: unknown; choice: "current" }
  | { field: string; expectedValue: unknown; choice: "candidate"; provider: string };

export function conflictFields<T extends ConflictField>(fields: readonly T[]): T[] {
  return fields.filter((field) => field.candidates.length > 0);
}

export function conflictResolutions(
  fields: readonly ConflictField[],
  choices: Readonly<Record<string, ConflictChoice | undefined>>
): ConflictResolution[] {
  const out: ConflictResolution[] = [];
  for (const field of conflictFields(fields)) {
    const choice = choices[field.field];
    if (!choice) continue;
    if (choice.kind === "current") {
      out.push({ field: field.field, expectedValue: field.value ?? null, choice: "current" });
      continue;
    }
    if (!field.candidates.some((candidate) => candidate.sourceProvider === choice.provider)) continue;
    out.push({
      field: field.field,
      expectedValue: field.value ?? null,
      choice: "candidate",
      provider: choice.provider,
    });
  }
  return out;
}

export function sameChoice(a: ConflictChoice | undefined, b: ConflictChoice): boolean {
  if (!a) return false;
  return a.kind === b.kind && (a.kind === "current" || (b.kind === "candidate" && a.provider === b.provider));
}
