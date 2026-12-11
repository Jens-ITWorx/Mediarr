import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { mintTestCapability } from "@mediarr/effects/testing";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { AudiobookImport } from "./pipeline.js";
import { AudiobookRepository } from "./repository.js";
import { audiobookAcquisitionAdmissibility } from "./replacement-readiness.js";
import {
  audiobookAlternateAdmissibility,
  audiobookContainerCodec,
  audiobookRepresentationLabel,
  audiobookWishAcquisitionState,
  evaluateAudiobookCutoff,
  parseAudiobookRepresentationWishDescriptor,
  readOpenAudiobookRepresentationWish,
} from "./representation-wishes.js";
import {
  parseAudiobookAcquisitionPayload,
  serializeAudiobookAcquisitionPayload,
} from "./acquisition-intent.js";

/** Ledger #286 — representation wishes, cutoff evaluation and imports beside the current copy. */
describe("Audiobook cutoff evaluation", () => {
  const rep = (id: string, container: string | null, status = "filled", isDefault = false) => ({
    id,
    container,
    status,
    isDefault,
  });
  const flac = { version: 1, tier: "lossless", codec: "flac" } as const;
  it("ST023 does not fulfill an M4B convention from an AAC family alone", () => {
    const base = {
      target: { version: 1, tier: "lossy", codec: "aac" },
      container: "m4b" as const,
      upgradesAllowed: true,
    };
    expect(
      evaluateAudiobookCutoff({ ...base, representations: [rep("m4a", "mp4-aac")] }).state
    ).toBe("unknown");
    expect(
      evaluateAudiobookCutoff({
        ...base,
        representations: [{ ...rep("m4a", "mp4-aac"), singleM4b: false }],
      }).state
    ).toBe("unmet");
    expect(
      evaluateAudiobookCutoff({
        ...base,
        representations: [{ ...rep("m4b", "mp4-aac"), singleM4b: true }],
      }).state
    ).toBe("met");
  });

  it("maps measured container families to codecs, never extensions", () => {
    expect(audiobookContainerCodec("mpeg-audio")).toBe("mp3");
    expect(audiobookContainerCodec("mp4-aac")).toBe("aac");
    expect(audiobookContainerCodec("flac")).toBe("flac");
    expect(audiobookContainerCodec("mp3")).toBeNull();
    expect(audiobookContainerCodec(null)).toBeNull();
  });

  it("is unmet when every current copy is below the target, met when one meets it", () => {
    const unmet = evaluateAudiobookCutoff({
      target: flac,
      upgradesAllowed: true,
      representations: [rep("a", "mpeg-audio", "filled", true)],
    });
    expect(unmet.state).toBe("unmet");
    expect(unmet.currentRepresentationId).toBe("a");
    expect(unmet.reason).toMatch(/MP3 \(lossy\), below the FLAC \(lossless\) cutoff/);
    expect(
      evaluateAudiobookCutoff({
        target: flac,
        upgradesAllowed: true,
        representations: [rep("a", "mpeg-audio", "filled", true), rep("b", "flac")],
      }).state
    ).toBe("met");
  });

  it("treats a same-tier codec mismatch as unmet and a lossless copy as above a lossy goal", () => {
    const opus = { version: 1, tier: "lossy", codec: "opus" } as const;
    expect(
      evaluateAudiobookCutoff({
        target: opus,
        upgradesAllowed: true,
        representations: [rep("a", "mp4-aac")],
      }).state
    ).toBe("unmet");
    expect(
      evaluateAudiobookCutoff({
        target: opus,
        upgradesAllowed: true,
        representations: [rep("a", "flac")],
      }).state
    ).toBe("met");
    expect(
      evaluateAudiobookCutoff({
        target: { version: 1, tier: "lossy" },
        upgradesAllowed: true,
        representations: [rep("a", "mp4-aac")],
      }).state
    ).toBe("met");
  });

  it("never guesses: unknown codecs, missing policy, disabled upgrades and no copy", () => {
    expect(
      evaluateAudiobookCutoff({
        target: flac,
        upgradesAllowed: true,
        representations: [rep("a", "unknown")],
      }).state
    ).toBe("unknown");
    expect(
      evaluateAudiobookCutoff({
        target: null,
        upgradesAllowed: true,
        representations: [rep("a", "mpeg-audio")],
      }).state
    ).toBe("unknown");
    expect(
      evaluateAudiobookCutoff({
        target: flac,
        upgradesAllowed: false,
        representations: [rep("a", "mpeg-audio")],
      }).state
    ).toBe("upgrades_disabled");
    expect(
      evaluateAudiobookCutoff({
        target: flac,
        upgradesAllowed: true,
        representations: [rep("a", "mpeg-audio", "retired"), rep("b", "flac", "incomplete")],
      }).state
    ).toBe("not_applicable");
  });

  it("reports an unreadable policy as an explicit unavailable state", () => {
    const evaluation = evaluateAudiobookCutoff({
      target: flac,
      upgradesAllowed: true,
      unavailable: "policy unreadable",
      representations: [rep("a", "mpeg-audio")],
    });
    expect(evaluation).toMatchObject({ state: "unavailable", reason: "policy unreadable" });
  });

  it("labels rendition goals folder-safely", () => {
    expect(audiobookRepresentationLabel(flac)).toBe("FLAC");
    expect(audiobookRepresentationLabel({ version: 1, tier: "lossless" })).toBe("Lossless");
    expect(audiobookRepresentationLabel({ version: 1, tier: "lossy" })).toBe("Lossy");
  });
});

describe("Audiobook acquisition payload wish evidence", () => {
  const base = {
    version: 1 as const,
    editionId: randomUUID(),
    manual: false,
    materialBindingSha256: "a".repeat(64),
    policySha256: "b".repeat(64),
    qualityProfileId: null,
    resolvedProfileId: randomUUID(),
    audioTarget: { version: 1 as const, tier: "lossless" as const, codec: "flac" },
    libraryRoot: path.resolve("/library/audiobooks"),
  };

  it("keeps a payload without a wish byte-identical", () => {
    const raw = serializeAudiobookAcquisitionPayload(base);
    expect(raw).not.toContain("representationWish");
    expect(serializeAudiobookAcquisitionPayload(parseAudiobookAcquisitionPayload(raw))).toBe(raw);
  });

  it("round-trips an exact wish descriptor and refuses a malformed one", () => {
    const representationWish = {
      id: randomUUID(),
      purpose: "upgrade" as const,
      label: "FLAC",
      sourceRepresentationId: randomUUID(),
    };
    const raw = serializeAudiobookAcquisitionPayload({ ...base, representationWish });
    expect(parseAudiobookAcquisitionPayload(raw).representationWish).toEqual(representationWish);
    for (const bad of [
      { ...representationWish, label: "../x" },
      { ...representationWish, purpose: "replace" },
      { ...representationWish, extra: 1 },
    ])
      expect(() =>
        parseAudiobookAcquisitionPayload(JSON.stringify({ ...base, representationWish: bad }))
      ).toThrow();
    expect(() => parseAudiobookRepresentationWishDescriptor({ id: "x" })).toThrow();
  });
});

describe.each(await testDialects())(
  "Audiobook alternative representation [$name]",
  ({ create }) => {
    const probeFor = (codec: string, format: string) => async () =>
      JSON.stringify({
        format: { format_name: format, duration: "60", tags: {} },
        streams: [{ codec_type: "audio", codec_name: codec, channels: 2, duration: "60" }],
        chapters: [{ start_time: "0", end_time: "60", tags: { title: "Only chapter" } }],
      });

    async function setup() {
      const { handle, cleanup } = await create();
      const dir = mkdtempSync(path.join(tmpdir(), "mediarr-audiobook-alternate-"));
      const db = handle.db;
      const repo = new AudiobookRepository(db);
      const author = await repo.findOrCreateAuthor({ name: "Synthetic Alternate Author" });
      const work = await repo.findOrCreateWork(author, { title: "Synthetic Alternate Work" });
      const editionId = await repo.createEdition({ workIdentityId: work });
      const root = path.join(dir, "library");
      mkdirSync(root);
      const importer = (codec: string, format: string) =>
        new AudiobookImport(db, {
          libraryRoot: root,
          importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
          authorizeWrite: testWriteAuthorizer(),
          authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
          probeRunner: probeFor(codec, format),
        });
      let n = 0;
      const source = (name: string, bytes: string) => {
        const folder = path.join(dir, `download-${n++}`);
        mkdirSync(folder);
        const file = path.join(folder, name);
        writeFileSync(file, bytes);
        return file;
      };
      return {
        db,
        editionId,
        importer,
        source,
        done: async () => {
          await cleanup();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    }

    async function wish(db: Db, editionId: string, sourceRepresentationId: string | null) {
      const id = randomUUID();
      await db
        .insertInto("audiobook_representation_wishes")
        .values({
          id,
          edition_identity_id: editionId,
          purpose: "upgrade",
          audio_target: null,
          label: "FLAC",
          source_representation_id: sourceRepresentationId,
          status: "wanted",
          representation_id: null,
          reason: "fixture",
          created_by: null,
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();
      return id;
    }

    it("imports beside the current copy into a sibling folder and leaves the current copy untouched", async () => {
      const { db, editionId, importer, source, done } = await setup();
      try {
        const first = await importer("mp3", "mp3").importRepresentation(editionId, {
          sourceFiles: [{ path: source("book.mp3", "synthetic lossy audiobook") }],
        });
        expect(first.status, JSON.stringify(first)).toBe("imported");
        const current = first.files[0]!;
        const before = statSync(current, { bigint: true });
        const chaptersBefore = await new AudiobookRepository(db).getChapters(editionId);
        expect(chaptersBefore).toHaveLength(1);
        expect((await audiobookAcquisitionAdmissibility(db, editionId)).kind).toBe("blocked");

        const wishId = await wish(db, editionId, first.representationId);
        expect(await audiobookAlternateAdmissibility(db, editionId, wishId)).toEqual({
          kind: "alternate",
          wishId,
          currentRepresentationIds: [first.representationId],
        });

        const second = await importer("flac", "flac").importRepresentation(editionId, {
          sourceFiles: [{ path: source("book.flac", "synthetic lossless audiobook") }],
          alternate: { label: "FLAC" },
        });
        expect(second.status, JSON.stringify(second)).toBe("imported");
        const placed = second.files[0]!;
        expect(path.basename(path.dirname(placed))).toBe(
          `${path.basename(path.dirname(current))} [FLAC]`
        );
        expect(readFileSync(placed, "utf8")).toBe("synthetic lossless audiobook");
        // the current copy: same bytes, same inode, same mtime, still the default
        const after = statSync(current, { bigint: true });
        expect(readFileSync(current, "utf8")).toBe("synthetic lossy audiobook");
        expect([after.ino, after.mtimeNs, after.size]).toEqual([
          before.ino,
          before.mtimeNs,
          before.size,
        ]);
        const reps = await db
          .selectFrom("audiobook_representations")
          .select(["id", "status", "is_default", "container"])
          .where("edition_identity_id", "=", editionId)
          .orderBy("created_at")
          .execute();
        expect(reps.find((r) => r.id === first.representationId)).toMatchObject({
          status: "filled",
          is_default: 1,
          container: "mpeg-audio",
        });
        expect(reps.find((r) => r.id === second.representationId)).toMatchObject({
          status: "filled",
          is_default: 0,
          container: "flac",
        });
        // the edition timeline is not rewritten by the extra copy
        expect(await new AudiobookRepository(db).getChapters(editionId)).toEqual(chaptersBefore);
        // the sidecars of both copies are separate files
        expect(readFileSync(path.join(path.dirname(placed), "metadata.opf"), "utf8")).toContain(
          "Synthetic Alternate Work"
        );
      } finally {
        await done();
      }
    });

    it("refuses an invalid label and a set the current copy cannot absorb", async () => {
      const { db, editionId, importer, source, done } = await setup();
      try {
        const refused = await importer("flac", "flac").importRepresentation(editionId, {
          sourceFiles: [{ path: source("book.flac", "x") }],
          alternate: { label: "../escape" },
        });
        expect(refused.status).toBe("rejected");
        expect(await db.selectFrom("audiobook_representations").select("id").execute()).toEqual([]);
        expect(await db.selectFrom("import_plans").select("id").execute()).toEqual([]);
      } finally {
        await done();
      }
    });

    it("blocks alternate admission without a complete current copy, when filled, or when not wanted", async () => {
      const { db, editionId, importer, source, done } = await setup();
      try {
        const orphan = await wish(db, editionId, null);
        expect(await audiobookAlternateAdmissibility(db, editionId, orphan)).toEqual({
          kind: "blocked",
          code: "no_current_copy",
        });
        await db.deleteFrom("audiobook_representation_wishes").execute();
        const first = await importer("mp3", "mp3").importRepresentation(editionId, {
          sourceFiles: [{ path: source("book.mp3", "synthetic lossy audiobook") }],
        });
        const wishId = await wish(db, editionId, first.representationId);
        // an incomplete extra representation is review work first
        const repo = new AudiobookRepository(db);
        const stray = await repo.createRepresentation({
          editionIdentityId: editionId,
          kind: "multi-file",
          source: "acquired",
        });
        await repo.setRepresentationStatus(stray, "incomplete");
        expect(await audiobookAlternateAdmissibility(db, editionId, wishId)).toEqual({
          kind: "blocked",
          code: "current_incomplete",
        });
        await repo.setRepresentationStatus(stray, "retired");
        // a completed acquisition intent carrying the wish fills it
        const grabId = randomUUID();
        await db
          .insertInto("grabs")
          .values({
            id: grabId,
            resource_ref: `audiobook-edition:${editionId}`,
            release_title: "Synthetic alternate release",
            status: "imported",
            grabbed_at: nowIso(),
            correlation_id: randomUUID(),
            completed_at: nowIso(),
            import_plan_id: null,
            indexer_id: null,
            download_client_id: null,
            external_client_job_id: null,
            stall_strikes: null,
            last_progress: null,
            last_progress_at: null,
            failure_reason: null,
            output_path: null,
            representation_slot: null,
            representation_slot_id: null,
            representation_slot_key: null,
            idempotency_key: null,
          })
          .execute();
        await db
          .insertInto("audiobook_acquisition_intents")
          .values({
            grab_id: grabId,
            edition_identity_id: editionId,
            payload: JSON.stringify({ representationWish: { id: wishId } }),
            status: "completed",
            plan_id: first.fulfillmentPlanId!,
            representation_id: first.representationId,
            created_at: nowIso(),
            updated_at: nowIso(),
            completed_at: nowIso(),
          })
          .execute();
        expect(await audiobookWishAcquisitionState(db, { id: wishId, editionId })).toEqual({
          acquiring: false,
          representationId: first.representationId,
          acquiredTarget: null,
        });
        // a pending intent whose grab failed never pins the wish as acquiring
        const failedGrab = randomUUID();
        await db
          .insertInto("grabs")
          .values({
            id: failedGrab,
            resource_ref: `audiobook-edition:${editionId}`,
            release_title: "Synthetic failed release",
            status: "failed",
            grabbed_at: nowIso(),
            correlation_id: randomUUID(),
            completed_at: null,
            import_plan_id: null,
            indexer_id: null,
            download_client_id: null,
            external_client_job_id: null,
            stall_strikes: null,
            last_progress: null,
            last_progress_at: null,
            failure_reason: "synthetic rejection",
            output_path: null,
            representation_slot: null,
            representation_slot_id: null,
            representation_slot_key: null,
            idempotency_key: null,
          })
          .execute();
        await db
          .insertInto("audiobook_acquisition_intents")
          .values({
            grab_id: failedGrab,
            edition_identity_id: editionId,
            payload: JSON.stringify({ representationWish: { id: wishId } }),
            status: "pending",
            plan_id: null,
            representation_id: null,
            created_at: nowIso(),
            updated_at: nowIso(),
            completed_at: null,
          })
          .execute();
        expect((await audiobookWishAcquisitionState(db, { id: wishId, editionId })).acquiring).toBe(
          false
        );
        expect(await audiobookAlternateAdmissibility(db, editionId, wishId)).toEqual({
          kind: "blocked",
          code: "wish_filled",
        });
        await db
          .updateTable("audiobook_representation_wishes")
          .set({ status: "cancelled" })
          .execute();
        expect(await readOpenAudiobookRepresentationWish(db, editionId)).toBeNull();
        expect(await audiobookAlternateAdmissibility(db, editionId, wishId)).toEqual({
          kind: "blocked",
          code: "wish_unavailable",
        });
      } finally {
        await done();
      }
    });

    it("allows at most one wanted wish per edition", async () => {
      const { db, editionId, done } = await setup();
      try {
        await wish(db, editionId, null);
        await expect(wish(db, editionId, null)).rejects.toThrow();
      } finally {
        await done();
      }
    });
  }
);
