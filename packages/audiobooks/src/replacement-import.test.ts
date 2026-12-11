import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { mintTestCapability } from "@mediarr/effects/testing";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { AudiobookImport } from "./pipeline.js";
import { AudiobookRepository } from "./repository.js";
import { audiobookAcquisitionAdmissibility } from "./replacement-readiness.js";

/** Master TODO 286 — a replacement import lands where the recycled copy was. */
describe.each(await testDialects())("Audiobook replacement import [$name]", ({ create }) => {
  async function setup() {
    const { handle, cleanup } = await create();
    const dir = mkdtempSync(path.join(tmpdir(), "mediarr-audiobook-replacement-import-"));
    const db = handle.db;
    const repo = new AudiobookRepository(db);
    const author = await repo.findOrCreateAuthor({ name: "Synthetic Replacement Author" });
    const work = await repo.findOrCreateWork(author, { title: "Synthetic Replacement Work" });
    const editionId = await repo.createEdition({ workIdentityId: work });
    const root = path.join(dir, "library");
    mkdirSync(root);
    const importer = new AudiobookImport(db, {
      libraryRoot: root,
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
      probeRunner: async () =>
        JSON.stringify({
          format: { format_name: "mp3", duration: "60", tags: {} },
          streams: [{ codec_type: "audio", codec_name: "mp3", channels: 2, duration: "60" }],
          chapters: [],
        }),
    });
    let imports = 0;
    const importOnce = async (bytes: string, edition = editionId) => {
      const folder = path.join(dir, `download-${String.fromCharCode(97 + imports++)}`);
      mkdirSync(folder);
      const source = path.join(folder, "book.mp3");
      writeFileSync(source, bytes);
      return importer.importRepresentation(edition, { sourceFiles: [{ path: source }] });
    };
    return {
      db,
      dir,
      editionId,
      importOnce,
      otherEdition: () =>
        repo.createEdition({ workIdentityId: work, narrators: ["Other Narrator"] }),
      done: async () => {
        await cleanup();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  /** What the reviewed keep-monitoring recycle leaves behind (commands.recycleFileSet). */
  async function recycle(db: Db, dir: string, editionId: string, target: string) {
    // the audio part and the journaled sidecars (metadata.opf) are all the edition's files
    const assets = await db
      .selectFrom("file_assets")
      .select(["id", "path"])
      .where("missing_since", "is", null)
      .execute();
    const now = nowIso();
    for (const [index, asset] of assets.entries()) {
      renameSync(asset.path, path.join(dir, `recycled-${index}`));
      await db
        .updateTable("file_assets")
        .set({ missing_since: now, updated_at: now })
        .where("id", "=", asset.id)
        .execute();
      await db
        .updateTable("ownership_claims")
        .set({ active: 0, removed_at: now })
        .where("owner_kind", "=", "library")
        .where("owner_ref", "=", asset.id)
        .execute();
      await db
        .updateTable("audiobook_parts")
        .set({ file_asset_id: null, status: "missing" })
        .where("file_asset_id", "=", asset.id)
        .execute();
    }
    await db
      .updateTable("audiobook_representations")
      .set({ status: "retired", is_default: 0, updated_at: now })
      .where("edition_identity_id", "=", editionId)
      .execute();
    return assets.find((asset) => asset.path === target)!.id;
  }

  it("reuses the recycled file record and fills a new default representation", async () => {
    const { db, dir, editionId, importOnce, done } = await setup();
    try {
      const first = await importOnce("synthetic low bitrate audiobook");
      expect(first.status, JSON.stringify(first)).toBe("imported");
      const target = first.files[0]!;
      const oldAsset = await recycle(db, dir, editionId, target);
      expect((await audiobookAcquisitionAdmissibility(db, editionId)).kind).toBe("replacement");

      const second = await importOnce("synthetic better audiobook bytes");
      expect(second.status, JSON.stringify(second)).toBe("imported");
      expect(second.files[0]).toBe(target);
      expect(readFileSync(target, "utf8")).toBe("synthetic better audiobook bytes");
      const assets = await db
        .selectFrom("file_assets")
        .select(["id", "missing_since", "size_bytes"])
        .where("path", "=", target)
        .execute();
      expect(assets).toEqual([
        {
          id: oldAsset,
          missing_since: null,
          size_bytes: "synthetic better audiobook bytes".length,
        },
      ]);
      const reps = await db
        .selectFrom("audiobook_representations")
        .select(["status", "is_default"])
        .where("edition_identity_id", "=", editionId)
        .orderBy("created_at")
        .execute();
      expect(reps.map((rep) => rep.status).sort()).toEqual(["filled", "retired"]);
      expect(reps.find((rep) => rep.status === "filled")?.is_default).toBe(1);
      // the filled copy closes the replacement again
      expect(await audiobookAcquisitionAdmissibility(db, editionId)).toEqual({
        kind: "blocked",
        code: "has_files",
      });
    } finally {
      await done();
    }
  });

  it("never adopts a recycled record that is still referenced", async () => {
    const { db, dir, editionId, importOnce, done } = await setup();
    try {
      const first = await importOnce("synthetic low bitrate audiobook");
      expect(first.status).toBe("imported");
      const target = first.files[0]!;
      const oldAsset = await recycle(db, dir, editionId, target);
      // a stale part link still names the old record
      await db
        .updateTable("audiobook_parts")
        .set({ file_asset_id: oldAsset })
        .where("status", "=", "missing")
        .execute();
      const second = await importOnce("synthetic better audiobook bytes");
      expect(second.status).not.toBe("imported");
      expect(
        await db
          .selectFrom("file_assets")
          .select("missing_since")
          .where("id", "=", oldAsset)
          .executeTakeFirstOrThrow()
      ).not.toMatchObject({ missing_since: null });
    } finally {
      await done();
    }
  });

  it("never adopts a recycled record that still carries per-file state", async () => {
    const { db, dir, editionId, importOnce, done } = await setup();
    try {
      const first = await importOnce("synthetic low bitrate audiobook");
      expect(first.status).toBe("imported");
      const target = first.files[0]!;
      const oldAsset = await recycle(db, dir, editionId, target);
      // an operator's language correction was made for the old bytes
      await db
        .insertInto("file_language_overrides")
        .values({
          file_asset_id: oldAsset,
          audio_languages: JSON.stringify(["nl"]),
          analysed_languages: JSON.stringify(["en"]),
          file_fingerprint: "1:1",
          reason: "fixture",
          set_by: null,
          set_at: nowIso(),
        })
        .execute();
      const second = await importOnce("synthetic better audiobook bytes");
      expect(second.status).not.toBe("imported");
      expect(
        await db
          .selectFrom("file_assets")
          .select("missing_since")
          .where("id", "=", oldAsset)
          .executeTakeFirstOrThrow()
      ).not.toMatchObject({ missing_since: null });
    } finally {
      await done();
    }
  });

  it("never lets another edition adopt the recycled records in a shared folder", async () => {
    const { db, dir, editionId, importOnce, otherEdition, done } = await setup();
    try {
      const first = await importOnce("synthetic low bitrate audiobook");
      expect(first.status).toBe("imported");
      const oldAsset = await recycle(db, dir, editionId, first.files[0]!);
      const other = await otherEdition();
      const second = await importOnce("synthetic other edition bytes", other);
      if (second.status === "imported") {
        // a distinct folder is fine; the recycled record must never be taken over
        expect(second.files[0]).not.toBe(first.files[0]);
      }
      expect(
        await db
          .selectFrom("file_assets")
          .select("missing_since")
          .where("id", "=", oldAsset)
          .executeTakeFirstOrThrow()
      ).not.toMatchObject({ missing_since: null });
    } finally {
      await done();
    }
  });
});
