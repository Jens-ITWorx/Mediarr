import { canonicalBookIsbn } from "./isbn.js";
import type { BookTruth } from "./identify.js";
import type { DesiredFormat } from "./acquire.js";
import type { ResolvedBookField } from "./metadata.js";

/**
 * Books conflict taxonomy (§5).
 *
 * A book import can go wrong in ways that a generic "import failed" hides completely — and the
 * remedies are entirely different. Wanting the EPUB and receiving a PDF is not the same problem as
 * two editions competing for one slot, and telling an operator only that "it failed" leaves them to
 * re-derive which it was. Every conflict therefore names itself and carries the evidence that
 * produced it plus the remedy that resolves it.
 */

export type BookConflictCode =
  | "WRONG_FORMAT"
  | "ISBN_CONFLICT"
  | "ISBN_INVALID"
  | "EDITION_AMBIGUOUS"
  | "DUPLICATE_FORMAT"
  | "WORK_AMBIGUOUS"
  | "CORRUPT_EPUB"
  | "INVALID_PDF"
  | "METADATA_CONFLICT";

export interface BookConflict {
  code: BookConflictCode;
  message: string;
  /** what an operator can actually do about it */
  remediation: string;
  /** the concrete signals behind the verdict — never a bare code */
  evidence: string[];
  /** true when nothing may be imported until a human decides */
  blocking: boolean;
}

export interface BookConflictInput {
  truth: BookTruth | null;
  intendedFormat?: DesiredFormat | null;
  /** ISBN recorded on the canonical edition this import targets */
  targetIsbn?: string | null;
  /** editions of the work that could plausibly receive this file */
  candidateEditions?: { id: string; isbn: string | null; editionName: string | null }[];
  /** formats already present on the target edition */
  existingFormats?: string[];
  /** works that matched the same evidence */
  candidateWorks?: { id: string; title: string }[];
  /** reconciled metadata, so a source disagreement can be surfaced */
  metadata?: ResolvedBookField[];
}

/**
 * Classify everything wrong with one candidate import. Returns an empty list when the import is
 * unambiguous — the absence of conflicts is itself a useful, checkable statement.
 */
export function detectBookConflicts(input: BookConflictInput): BookConflict[] {
  const conflicts: BookConflict[] = [];
  const { truth } = input;

  if (truth) {
    // --- container-level problems: the file is not what it claims or is unusable ---
    if (
      truth.format === "epub" &&
      truth.warning &&
      /OPF|unreadable|metadata/i.test(truth.warning)
    ) {
      conflicts.push({
        code: "CORRUPT_EPUB",
        message: "The EPUB could not be read as a valid publication.",
        remediation:
          "Replace the file — a book whose package document cannot be parsed will not open in a reader either.",
        evidence: [truth.warning, `container=${truth.format}`],
        blocking: true,
      });
    }
    if (truth.format === "unknown") {
      conflicts.push({
        code: truth.path.toLowerCase().endsWith(".pdf") ? "INVALID_PDF" : "CORRUPT_EPUB",
        message: "The file's bytes do not identify it as a book at all.",
        remediation: "Replace the file; its content does not match any format Mediarr can verify.",
        evidence: [`container=unknown`, truth.warning ?? "no recognisable signature"],
        blocking: true,
      });
    }
    if (
      input.intendedFormat &&
      truth.format !== "unknown" &&
      truth.format !== input.intendedFormat
    ) {
      conflicts.push({
        code: "WRONG_FORMAT",
        message: `Wanted ${input.intendedFormat.toUpperCase()} but the file is really ${truth.format.toUpperCase()}.`,
        remediation:
          "Import it against the format it actually is, or find a release that genuinely provides the wanted format.",
        evidence: [
          `intended=${input.intendedFormat}`,
          `actual=${truth.format} (from magic bytes)`,
          ...(truth.extensionMismatch ? ["the extension disagrees with the content"] : []),
        ],
        blocking: true,
      });
    }
  }

  // --- identity-level problems ---
  const fileIsbn = canonicalBookIsbn(truth?.isbn);
  const targetIsbn = canonicalBookIsbn(input.targetIsbn);
  if (
    input.targetIsbn != null &&
    (!targetIsbn || truth?.isbnEvidenceInvalid || (truth?.isbn != null && !fileIsbn))
  ) {
    conflicts.push({
      code: "ISBN_INVALID",
      message: "The stated ISBN evidence for the pinned Edition could not be verified.",
      remediation:
        "Review the file and target Edition ISBN before attaching it; invalid stated evidence cannot be treated as a missing ISBN.",
      evidence: [
        !targetIsbn
          ? "target ISBN syntax or check digit is invalid"
          : "file ISBN syntax or check digit is invalid",
      ],
      blocking: true,
    });
  }
  if (fileIsbn && targetIsbn && fileIsbn !== targetIsbn) {
    conflicts.push({
      code: "ISBN_CONFLICT",
      message: `The file declares ISBN ${fileIsbn} but the target edition is ${targetIsbn}.`,
      remediation:
        "An ISBN identifies an EDITION, so this is a different edition rather than another copy. Attach it to its own edition, or correct the target.",
      evidence: [`file=${fileIsbn}`, `edition=${targetIsbn}`],
      blocking: true,
    });
  }

  const editions = input.candidateEditions ?? [];
  if (editions.length > 1 && !targetIsbn) {
    conflicts.push({
      code: "EDITION_AMBIGUOUS",
      message: `${editions.length} editions of this work could receive the file and nothing distinguishes them.`,
      remediation:
        "Pick the edition explicitly; an illustrated or anniversary edition is not a copy of the standard one.",
      evidence: editions
        .slice(0, 6)
        .map((e) => `${e.editionName ?? "unnamed edition"}${e.isbn ? ` (ISBN ${e.isbn})` : ""}`),
      blocking: true,
    });
  }

  const works = input.candidateWorks ?? [];
  if (works.length > 1) {
    conflicts.push({
      code: "WORK_AMBIGUOUS",
      message: `The evidence matches ${works.length} different works.`,
      remediation:
        "Choose the work explicitly, or supply an ISBN so the identity resolves on its own.",
      evidence: works.slice(0, 6).map((w) => w.title),
      blocking: true,
    });
  }

  // --- already-satisfied ---
  const existing = (input.existingFormats ?? []).map((f) => f.toLowerCase());
  if (truth && truth.format !== "unknown" && existing.includes(truth.format)) {
    conflicts.push({
      code: "DUPLICATE_FORMAT",
      message: `This edition already has a ${truth.format.toUpperCase()}.`,
      remediation:
        "Keep the existing file, or replace it deliberately — importing a second copy of the same format would leave the slot ambiguous.",
      evidence: [`existing=${existing.join(", ")}`, `incoming=${truth.format}`],
      blocking: true,
    });
  }

  // --- non-blocking: sources disagree about what this book IS ---
  const metadataConflicts = (input.metadata ?? []).filter((f) => f.conflicted);
  if (metadataConflicts.length > 0) {
    conflicts.push({
      code: "METADATA_CONFLICT",
      message: `${metadataConflicts.length} field(s) have competing values from different sources.`,
      remediation:
        "Review the field provenance and lock the correct value; the stronger source was used and the alternatives were kept.",
      evidence: metadataConflicts
        .slice(0, 8)
        .map(
          (f) =>
            `${f.field}: "${String(f.value)}" (${f.origin}) vs ${f.alternatives
              .map((a) => `"${String(a.value)}" (${a.origin})`)
              .join(", ")}`
        ),
      // metadata disagreement is worth surfacing but must not stop a correct file being filed
      blocking: false,
    });
  }

  return conflicts;
}

/** The Attention Inbox fingerprint for a book conflict — stable, so repeats dedupe into one incident. */
export function bookConflictFingerprint(resourceRef: string, code: BookConflictCode): string {
  return `books:${resourceRef}:${code.toLowerCase()}`;
}
