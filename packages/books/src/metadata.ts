import type { Db } from "@mediarr/database";
import { MetadataRepository } from "@mediarr/domain";
import type { BookTruth } from "./identify.js";
import { parseBookFilename } from "./matcher.js";

/**
 * Books metadata reconciliation (§1).
 *
 * Three sources describe the same book and they routinely disagree: a metadata PROVIDER (Open
 * Library), the FILE itself (an EPUB's OPF package document), and the FILENAME. This resolves them
 * per field with evidence-based precedence, records where every value came from, and surfaces
 * disagreements instead of silently picking one.
 *
 * Precedence is by how much the source actually KNOWS, not by convenience:
 *   provider  — a catalogue that resolved a canonical identity
 *   file      — the artefact's own statement about itself
 *   filename  — an inference from a string someone typed
 *
 * Two rules stop this from destroying good data:
 *  - a manually LOCKED field is never overwritten (enforced by `MetadataRepository`), and
 *  - a weaker source never replaces a value a stronger source already supplied — it is recorded as
 *    a candidate so the disagreement stays inspectable.
 */

export type EvidenceSource = "provider" | "file" | "filename" | "manual";

/** Higher wins. Deliberately sparse — adding a source means deciding where it ranks. */
const SOURCE_RANK: Record<EvidenceSource, number> = {
  manual: 400,
  provider: 300,
  file: 200,
  filename: 100,
};

export const BOOK_METADATA_FIELDS = [
  "title",
  "author",
  "language",
  "publisher",
  "publishDate",
  "year",
  "editionTitle",
  "series",
  "seriesPosition",
  "overview",
  "genres",
  "isbn10",
  "isbn13",
  "cover",
  "pageCount",
] as const;
export type BookMetadataField = (typeof BOOK_METADATA_FIELDS)[number];

export interface FieldEvidence {
  field: BookMetadataField;
  value: unknown;
  source: EvidenceSource;
  /** the concrete origin, e.g. "openlibrary", "epub-opf", "filename" */
  origin: string;
  confidence: number;
}

export interface ResolvedBookField {
  field: BookMetadataField;
  value: unknown;
  source: EvidenceSource;
  origin: string;
  confidence: number;
  /** every value a WEAKER source offered for this field — kept so a disagreement is inspectable */
  alternatives: { value: unknown; source: EvidenceSource; origin: string }[];
  /** true when a weaker source disagreed rather than merely being absent */
  conflicted: boolean;
}

export interface BookMetadataReconciliation {
  resolved: ResolvedBookField[];
  conflicts: ResolvedBookField[];
  applied: BookMetadataField[];
  skippedLocked: BookMetadataField[];
}

function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

/** Compare two values for "meaningful disagreement" (formatting differences are not conflicts). */
function differs(a: unknown, b: unknown): boolean {
  if (typeof a === "string" && typeof b === "string") {
    return a.trim().toLowerCase() !== b.trim().toLowerCase();
  }
  if (Array.isArray(a) && Array.isArray(b)) return JSON.stringify(a) !== JSON.stringify(b);
  return a !== b;
}

/** Evidence a provider fetch contributed. Unknown keys are ignored rather than guessed at. */
export function providerEvidence(
  fields: Record<string, unknown>,
  origin: string,
  confidence: number
): FieldEvidence[] {
  const out: FieldEvidence[] = [];
  for (const field of BOOK_METADATA_FIELDS) {
    const value = fields[field];
    if (!isEmpty(value)) out.push({ field, value, source: "provider", origin, confidence });
  }
  return out;
}

/** Evidence the FILE itself supplied (an EPUB's OPF package document). */
export function fileEvidence(truth: BookTruth): FieldEvidence[] {
  const out: FieldEvidence[] = [];
  const push = (field: BookMetadataField, value: unknown): void => {
    if (!isEmpty(value)) {
      out.push({ field, value, source: "file", origin: `${truth.format}-opf`, confidence: 0.85 });
    }
  };
  push("title", truth.title);
  push("author", truth.authors.length > 0 ? truth.authors.join(", ") : null);
  push("language", truth.language);
  push("publisher", truth.publisher);
  push("year", truth.publishedYear);
  push("series", truth.series);
  push("seriesPosition", truth.seriesPosition);
  // An EPUB carries ONE identifier; classify it by length rather than asserting which form it is.
  if (truth.isbn) push(truth.isbn.length === 13 ? "isbn13" : "isbn10", truth.isbn);
  return out;
}

/** Evidence inferred from the filename — the weakest source, and labelled as such. */
export function filenameEvidence(fileName: string): FieldEvidence[] {
  const parsed = parseBookFilename(fileName);
  const out: FieldEvidence[] = [];
  const push = (field: BookMetadataField, value: unknown): void => {
    if (!isEmpty(value)) {
      out.push({ field, value, source: "filename", origin: "filename", confidence: 0.4 });
    }
  };
  push("title", parsed.title);
  push("author", parsed.author);
  push("series", parsed.series);
  push("seriesPosition", parsed.seriesPosition);
  push("year", parsed.year);
  return out;
}

/**
 * Resolve every field from the supplied evidence. The winner is the highest-ranked source (ties
 * broken by confidence); everything else is retained as an alternative, and a disagreement — as
 * opposed to a mere absence — is flagged as a conflict.
 */
export function reconcileBookMetadata(evidence: FieldEvidence[]): ResolvedBookField[] {
  const byField = new Map<BookMetadataField, FieldEvidence[]>();
  for (const e of evidence) {
    if (isEmpty(e.value)) continue;
    const list = byField.get(e.field) ?? [];
    list.push(e);
    byField.set(e.field, list);
  }

  const resolved: ResolvedBookField[] = [];
  for (const [field, candidates] of byField) {
    const ranked = [...candidates].sort(
      (a, b) => SOURCE_RANK[b.source] - SOURCE_RANK[a.source] || b.confidence - a.confidence
    );
    const winner = ranked[0]!;
    const alternatives = ranked
      .slice(1)
      .map((c) => ({ value: c.value, source: c.source, origin: c.origin }));
    resolved.push({
      field,
      value: winner.value,
      source: winner.source,
      origin: winner.origin,
      confidence: winner.confidence,
      alternatives,
      conflicted: alternatives.some((a) => differs(a.value, winner.value)),
    });
  }
  return resolved.sort((a, b) => a.field.localeCompare(b.field));
}

export class BookMetadataService {
  readonly #metadata: MetadataRepository;
  constructor(db: Db) {
    this.#metadata = new MetadataRepository(db);
  }

  /**
   * Persist reconciled metadata against a canonical identity, preserving provenance. A locked field
   * is left alone and reported; the losing values are recorded as candidates so the Metadata
   * Inspector can show what else was on offer and where it came from.
   */
  async apply(
    identityId: string,
    evidence: FieldEvidence[]
  ): Promise<BookMetadataReconciliation> {
    const resolved = reconcileBookMetadata(evidence);
    const applied: BookMetadataField[] = [];
    const skippedLocked: BookMetadataField[] = [];

    for (const field of resolved) {
      const result = await this.#metadata.setField(identityId, field.field, field.value, {
        provider: field.origin,
        confidence: field.confidence,
      });
      if (result.applied) applied.push(field.field);
      else skippedLocked.push(field.field);

      // losing values are kept as candidates — a conflict you cannot inspect is just data loss
      for (const alt of field.alternatives) {
        if (!differs(alt.value, field.value)) continue;
        await this.#metadata.recordCandidate(identityId, field.field, alt.value, alt.origin, 0.1);
      }
    }

    return {
      resolved,
      conflicts: resolved.filter((r) => r.conflicted),
      applied,
      skippedLocked,
    };
  }
}
