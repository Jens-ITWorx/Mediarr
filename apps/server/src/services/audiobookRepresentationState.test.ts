import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { nowIso, type AudiobookPartStatus } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { audiobookRepresentationStates } from "./representationState.js";

for (const dialect of await testDialects()) {
  async function fixture() {
    const ctx = await dialect.create();
    const db = ctx.handle.db;
    const repo = new AudiobookRepository(db);
    const author = await repo.findOrCreateAuthor({ name: "Inventory Author" });
    const work = await repo.findOrCreateWork(author, { title: "Inventory Work" });
    const edition = await repo.createEdition({ workIdentityId: work });
    const rep = await repo.createRepresentation({
      editionIdentityId: edition,
      kind: "multi-file",
      source: "acquired",
      isDefault: true,
    });
    let part = 0;
    const asset = async (size: number, missing = false) => {
      const id = randomUUID();
      const now = nowIso();
      await db
        .insertInto("file_assets")
        .values({
          id,
          path: `/synthetic/${id}.mp3`,
          size_bytes: size,
          mtime: null,
          media_info: null,
          discovered_at: now,
          verified_at: null,
          missing_since: missing ? now : null,
          created_at: now,
          updated_at: now,
          device_id: null,
          inode: null,
          link_count: null,
          quick_hash: null,
          import_quality: null,
          post_processing_until: null,
        })
        .execute();
      return id;
    };
    const add = async (file: string | null, status: AudiobookPartStatus = "present") => {
      const id = await repo.addPart({
        representationId: rep,
        disc: 1,
        part: ++part,
        status,
        fileAssetId: file,
      });
      await repo.setRepresentationStatus(rep, "filled", { partCount: part });
      return id;
    };
    const read = async () => (await audiobookRepresentationStates(db, edition))[0]!;
    return { db, repo, author, work, edition, rep, asset, add, read, cleanup: ctx.cleanup };
  }

  it(`${dialect.name}: totals unique present assets across every part without changing inventory`, async () => {
    const f = await fixture();
    try {
      const first = await f.asset(20);
      await f.add(first);
      await f.add(await f.asset(30));
      await f.add(first);
      const before = await f.db.selectFrom("audiobook_parts").selectAll().orderBy("id").execute();
      expect(await f.read()).toMatchObject({
        sizeBytes: 50,
        status: "present",
        monitored: true,
        detail: { presentParts: 3, partCount: 3, missingParts: [] },
        actions: { m4b: true, publish: true },
      });
      expect(await f.db.selectFrom("audiobook_parts").selectAll().orderBy("id").execute()).toEqual(
        before
      );
      expect(await f.db.selectFrom("events").selectAll().execute()).toEqual([]);
    } finally {
      await f.cleanup();
    }
  });

  for (const absence of [
    "unlinked",
    "orphan",
    "missing-asset",
    "expected",
    "missing-part",
    "duplicate",
  ] as const) {
    it(`${dialect.name}: ${absence} evidence cannot be presented as a complete audio set`, async () => {
      const f = await fixture();
      try {
        const present = await f.asset(20);
        await f.add(present);
        await f.add(
          absence === "unlinked"
            ? null
            : absence === "orphan"
              ? randomUUID()
              : await f.asset(30, absence === "missing-asset"),
          absence === "expected"
            ? "expected"
            : absence === "missing-part"
              ? "missing"
              : absence === "duplicate"
                ? "duplicate"
                : "present"
        );
        const row = await f.read();
        expect(row).toMatchObject({
          sizeBytes: ["expected", "missing-part", "duplicate"].includes(absence) ? 50 : 20,
          status: "incomplete",
          filePath: `/synthetic/${present}.mp3`,
          detail: { presentParts: 1, missingParts: [{ disc: 1, part: 2 }] },
          actions: { m4b: false, publish: false },
        });
      } finally {
        await f.cleanup();
      }
    });
  }

  it(`${dialect.name}: a filled marker with no live assets is missing and has no file action`, async () => {
    const f = await fixture();
    try {
      await f.add(await f.asset(50, true));
      expect(await f.read()).toMatchObject({
        sizeBytes: 0,
        filePath: null,
        status: "missing",
        detail: { presentParts: 0 },
        actions: { m4b: false, publish: false },
      });
    } finally {
      await f.cleanup();
    }
  });

  it(`${dialect.name}: absent part rows do not make a stored filled count complete`, async () => {
    const f = await fixture();
    try {
      await f.add(await f.asset(20));
      await f.repo.setRepresentationStatus(f.rep, "filled", { partCount: 2 });
      expect(await f.read()).toMatchObject({
        status: "incomplete",
        detail: { partCount: 2, presentParts: 1 },
        actions: { m4b: false, publish: false },
      });
    } finally {
      await f.cleanup();
    }
  });

  for (const sizes of [[-1, 20], [Number.MAX_SAFE_INTEGER, 1], [Number.MAX_SAFE_INTEGER + 1]]) {
    it(`${dialect.name}: unknown or unsafe byte totals stay unknown (${sizes.join(",")})`, async () => {
      const f = await fixture();
      try {
        for (const size of sizes) await f.add(await f.asset(size));
        expect((await f.read()).sizeBytes).toBeNull();
      } finally {
        await f.cleanup();
      }
    });
  }

  it(`${dialect.name}: a complete generated single-file representation keeps publishing but not M4B generation`, async () => {
    const f = await fixture();
    try {
      const generated = await f.repo.createRepresentation({
        editionIdentityId: f.edition,
        kind: "single-file",
        source: "generated",
        container: "m4b",
      });
      await f.repo.addPart({
        representationId: generated,
        disc: 1,
        part: 1,
        status: "present",
        fileAssetId: await f.asset(45),
      });
      await f.repo.setRepresentationStatus(generated, "filled", { partCount: 1 });
      const row = (await audiobookRepresentationStates(f.db, f.edition)).find(
        (rep) => rep.key === generated
      );
      expect(row).toMatchObject({
        status: "present",
        sizeBytes: 45,
        detail: { generated: true, presentParts: 1 },
        actions: { publish: true, m4b: false },
      });
    } finally {
      await f.cleanup();
    }
  });

  it(`${dialect.name}: attached files do not override unfinished validation or explicit failure`, async () => {
    const f = await fixture();
    try {
      await f.add(await f.asset(20));
      for (const [stored, status] of [
        ["validating", "searching"],
        ["incomplete", "incomplete"],
        ["wanted", "missing"],
        ["failed", "missing"],
      ] as const) {
        await f.repo.setRepresentationStatus(f.rep, stored);
        expect(await f.read()).toMatchObject({
          status,
          sizeBytes: 20,
          actions: { publish: false, m4b: false },
        });
      }
    } finally {
      await f.cleanup();
    }
  });

  it(`${dialect.name}: monitoring reflects edition, work and author instead of a constant`, async () => {
    const f = await fixture();
    try {
      await f.add(await f.asset(20));
      for (const value of [0, 2]) {
        await f.db
          .updateTable("authors")
          .set({ monitored: value })
          .where("identity_id", "=", f.author)
          .execute();
        expect((await f.read()).monitored).toBe(false);
      }
      await f.db
        .updateTable("authors")
        .set({ monitored: 1 })
        .where("identity_id", "=", f.author)
        .execute();
      await f.db
        .updateTable("works")
        .set({ monitored: 0 })
        .where("identity_id", "=", f.work)
        .execute();
      expect((await f.read()).monitored).toBe(false);
      await f.db
        .updateTable("works")
        .set({ monitored: 1 })
        .where("identity_id", "=", f.work)
        .execute();
      await f.db
        .updateTable("audiobook_editions")
        .set({ monitored: 0 })
        .where("identity_id", "=", f.edition)
        .execute();
      expect((await f.read()).monitored).toBe(false);
    } finally {
      await f.cleanup();
    }
  });
}
