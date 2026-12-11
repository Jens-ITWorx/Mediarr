import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { IdentityRepository, MetadataRepository } from "@mediarr/domain";
import {
  BookMetadataService,
  fileEvidence,
  filenameEvidence,
  providerEvidence,
  reconcileBookMetadata,
  type FieldEvidence,
} from "./metadata.js";
import type { BookTruth } from "./identify.js";

/**
 * Books metadata reconciliation (§1). The property under test is that the STRONGEST evidence wins,
 * weaker evidence is preserved rather than discarded, and disagreement is visible.
 */

let ctx: TestDbContext;

beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

const truth = (over: Partial<BookTruth> = {}): BookTruth => ({
  path: "/in/Some Author - Some Title.epub",
  format: "epub",
  sizeBytes: 100,
  extensionMismatch: false,
  title: null,
  authors: [],
  language: null,
  publisher: null,
  publishedYear: null,
  isbn: null,
  series: null,
  seriesPosition: null,
  warning: null,
  ...over,
});

describe("evidence precedence", () => {
  it("prefers the PROVIDER over the file, and the file over the filename", () => {
    const resolved = reconcileBookMetadata([
      ...filenameEvidence("Wrong Author - Wrong Title.epub"),
      ...fileEvidence(truth({ title: "File Title", authors: ["File Author"] })),
      ...providerEvidence({ title: "Provider Title", author: "Provider Author" }, "openlibrary", 0.9),
    ]);
    const title = resolved.find((r) => r.field === "title")!;
    expect(title.value).toBe("Provider Title");
    expect(title.source).toBe("provider");
    // the weaker answers are NOT thrown away
    expect(title.alternatives.map((a) => a.source)).toEqual(["file", "filename"]);
    expect(title.conflicted).toBe(true);
  });

  it("falls back to the file when no provider supplied the field", () => {
    const resolved = reconcileBookMetadata([
      ...filenameEvidence("Some Author - Some Title.epub"),
      ...fileEvidence(truth({ publisher: "Hodder" })),
      ...providerEvidence({ title: "Provider Title" }, "openlibrary", 0.9),
    ]);
    const publisher = resolved.find((r) => r.field === "publisher")!;
    expect(publisher.value).toBe("Hodder");
    expect(publisher.source).toBe("file");
  });

  it("uses the filename only when nothing better exists", () => {
    const resolved = reconcileBookMetadata(filenameEvidence("Terry Pratchett - Mort.epub"));
    expect(resolved.find((r) => r.field === "author")!.source).toBe("filename");
    expect(resolved.find((r) => r.field === "author")!.value).toBe("Terry Pratchett");
  });

  it("does not call a formatting difference a conflict", () => {
    const resolved = reconcileBookMetadata([
      { field: "title", value: "dune ", source: "file", origin: "epub-opf", confidence: 0.85 },
      { field: "title", value: "Dune", source: "provider", origin: "openlibrary", confidence: 0.9 },
    ]);
    const title = resolved.find((r) => r.field === "title")!;
    expect(title.value).toBe("Dune");
    expect(title.conflicted).toBe(false);
  });

  it("records agreement without flagging a conflict", () => {
    const resolved = reconcileBookMetadata([
      ...fileEvidence(truth({ title: "Dune", authors: ["Frank Herbert"] })),
      ...providerEvidence({ title: "Dune", author: "Frank Herbert" }, "openlibrary", 0.9),
    ]);
    expect(resolved.every((r) => !r.conflicted)).toBe(true);
  });

  it("ignores empty values so a blank provider field never beats real evidence", () => {
    const resolved = reconcileBookMetadata([
      ...fileEvidence(truth({ title: "Real Title" })),
      ...providerEvidence({ title: "", author: null, genres: [] }, "openlibrary", 0.9),
    ]);
    expect(resolved.find((r) => r.field === "title")!.value).toBe("Real Title");
  });

  it("classifies an EPUB identifier as ISBN-13 or ISBN-10 by its length", () => {
    expect(
      reconcileBookMetadata(fileEvidence(truth({ isbn: "9781473619814" }))).map((r) => r.field)
    ).toContain("isbn13");
    expect(
      reconcileBookMetadata(fileEvidence(truth({ isbn: "0441172717" }))).map((r) => r.field)
    ).toContain("isbn10");
  });

  it("keeps the canonical-ISBN precedence the spec requires", () => {
    // provider ISBN > EPUB OPF ISBN
    const resolved = reconcileBookMetadata([
      ...fileEvidence(truth({ isbn: "9780000000000" })),
      ...providerEvidence({ isbn13: "9781473619814" }, "openlibrary", 0.9),
    ]);
    const isbn = resolved.find((r) => r.field === "isbn13")!;
    expect(isbn.value).toBe("9781473619814");
    expect(isbn.source).toBe("provider");
    expect(isbn.conflicted).toBe(true);
  });
});

describe("persistence keeps provenance and never destroys stronger data", () => {
  async function newIdentity(): Promise<string> {
    return new IdentityRepository(ctx.handle.db).create("work");
  }

  it("writes the winning value with its ORIGIN as the provider", async () => {
    const id = await newIdentity();
    const result = await new BookMetadataService(ctx.handle.db).apply(id, [
      ...fileEvidence(truth({ title: "File Title" })),
      ...providerEvidence({ title: "Provider Title" }, "openlibrary", 0.9),
    ]);
    expect(result.applied).toContain("title");

    const row = await ctx.handle.db
      .selectFrom("metadata_fields")
      .selectAll()
      .where("identity_id", "=", id)
      .where("field", "=", "title")
      .executeTakeFirstOrThrow();
    expect(JSON.parse(row.value)).toBe("Provider Title");
    expect(row.source_provider).toBe("openlibrary"); // provenance, not a generic "books"
  });

  it("keeps the losing value as an inspectable candidate", async () => {
    const id = await newIdentity();
    await new BookMetadataService(ctx.handle.db).apply(id, [
      ...fileEvidence(truth({ title: "File Title" })),
      ...providerEvidence({ title: "Provider Title" }, "openlibrary", 0.9),
    ]);
    const candidates = await ctx.handle.db
      .selectFrom("metadata_field_candidates")
      .selectAll()
      .where("identity_id", "=", id)
      .where("field", "=", "title")
      .execute();
    // the disagreement is recoverable rather than silently dropped
    expect(candidates.map((c) => JSON.parse(c.value))).toContain("File Title");
  });

  it("NEVER overwrites a manually locked field", async () => {
    const id = await newIdentity();
    const metadata = new MetadataRepository(ctx.handle.db);
    await metadata.setField(id, "title", "Operator Title", { provider: "manual" });

    const result = await new BookMetadataService(ctx.handle.db).apply(
      id,
      providerEvidence({ title: "Provider Title" }, "openlibrary", 0.9)
    );
    expect(result.skippedLocked).toContain("title");

    const row = await ctx.handle.db
      .selectFrom("metadata_fields")
      .selectAll()
      .where("identity_id", "=", id)
      .where("field", "=", "title")
      .executeTakeFirstOrThrow();
    expect(JSON.parse(row.value)).toBe("Operator Title");
  });

  it("reports conflicts separately so they can be surfaced for review", async () => {
    const id = await newIdentity();
    const result = await new BookMetadataService(ctx.handle.db).apply(id, [
      ...fileEvidence(truth({ title: "File Title", authors: ["Same Author"] })),
      ...providerEvidence({ title: "Provider Title", author: "Same Author" }, "openlibrary", 0.9),
    ]);
    expect(result.conflicts.map((c) => c.field)).toEqual(["title"]);
    // an agreeing field is not noise in the conflict list
    expect(result.conflicts.map((c) => c.field)).not.toContain("author");
  });

  it("applies nothing when there is no evidence at all", async () => {
    const id = await newIdentity();
    const result = await new BookMetadataService(ctx.handle.db).apply(id, [] as FieldEvidence[]);
    expect(result.applied).toEqual([]);
    expect(result.resolved).toEqual([]);
  });
});
