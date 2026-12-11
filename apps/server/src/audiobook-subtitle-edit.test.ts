import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso, sql } from "@mediarr/database";
import { randomUUID } from "node:crypto";
import { loadConfig } from "@mediarr/config";
import { AudiobookImport, AudiobookRepository } from "@mediarr/audiobooks";
import { mintTestCapability } from "@mediarr/effects/testing";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

async function fixture(withSidecar = false) {
  const ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const parent = realpathSync(tmpdir());
  const dir = mkdtempSync(path.join(parent, "mediarr-audiobook-subtitle-"));
  const runtime = createRuntime(db, { dataDir: dir });
  const app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: ctx.handle,
    runtime,
    webDistDir: path.join(dir, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  expect(setup.statusCode, setup.body).toBe(200);
  const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  const repo = new AudiobookRepository(db);
  const authorId = await repo.findOrCreateAuthor({ name: "Subtitle Author" });
  const workId = await repo.findOrCreateWork(authorId, { title: "Subtitle Work" });
  const editionId = await repo.createEdition({
    workIdentityId: workId,
    subtitle: "Original subtitle",
    totalDurationSeconds: 60,
  });
  const siblingId = await repo.createEdition({
    workIdentityId: workId,
    subtitle: "Sibling subtitle",
  });
  await repo.setManualLocks(editionId, ["publisher", "narrators"]);
  const library = path.join(dir, "library");
  mkdirSync(library);
  const incoming = path.join(dir, "part.mp3");
  writeFileSync(incoming, "disposable subtitle import bytes\n");
  const imported = await new AudiobookImport(db, {
    libraryRoot: library,
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    probeRunner: async () =>
      JSON.stringify({
        format: { format_name: "mp3", duration: "60", tags: { track: "1", disc: "1" } },
        streams: [{ codec_type: "audio", codec_name: "mp3" }],
        chapters: [],
      }),
    authorizeWrite: testWriteAuthorizer(),
    authorizeMutate: async () => mintTestCapability("DB_MUTATE", "test.subtitle.fixture"),
  }).importRepresentation(editionId, {
    sourceFiles: [{ path: incoming }],
    sidecarPolicy: { opf: withSidecar, desc: false },
  });
  expect(imported.status, imported.reason ?? "").toBe("imported");
  const setting = async (key: string, value: string) => {
    await db
      .insertInto("app_settings")
      .values({ key, value, updated_at: nowIso() })
      .onConflict((c) => c.column("key").doUpdateSet({ value, updated_at: nowIso() }))
      .execute();
  };
  await setting("runtime.denyAllSideEffects", "0");
  const endpoint = `/api/v1/audiobooks/${editionId}/subtitle-metadata`;
  const get = () => app.inject({ url: endpoint, headers: { cookie } });
  const put = (expectedRevision: string, subtitle: unknown) =>
    app.inject({
      method: "PUT",
      url: endpoint,
      headers: { cookie },
      payload: { expectedRevision, changes: { subtitle } },
    });
  const stableGraph = async () => ({
    works: await db.selectFrom("works").selectAll().orderBy("identity_id").execute(),
    authors: await db.selectFrom("authors").selectAll().orderBy("identity_id").execute(),
    identities: await db.selectFrom("media_identities").selectAll().orderBy("id").execute(),
    files: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
    parts: await db.selectFrom("audiobook_parts").selectAll().orderBy("id").execute(),
    reps: await db.selectFrom("audiobook_representations").selectAll().orderBy("id").execute(),
    chapters: await db.selectFrom("audiobook_chapters").selectAll().orderBy("id").execute(),
    narrators: await db
      .selectFrom("audiobook_narrators")
      .selectAll()
      .orderBy("edition_identity_id")
      .orderBy("position")
      .execute(),
    journals: await db.selectFrom("import_plans").selectAll().orderBy("id").execute(),
    operations: await db.selectFrom("file_operations").selectAll().orderBy("id").execute(),
    intents: await db
      .selectFrom("audiobook_import_fulfillments")
      .selectAll()
      .orderBy("plan_id")
      .execute(),
    claims: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
    jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
    bytes: imported.files.map((file) => {
      const s = lstatSync(file, { bigint: true });
      return {
        file,
        bytes: readFileSync(file).toString("hex"),
        dev: s.dev,
        ino: s.ino,
        size: s.size,
        mtime: s.mtimeNs,
        ctime: s.ctimeNs,
      };
    }),
  });
  return {
    db,
    app,
    runtime,
    repo,
    cookie,
    authorId,
    workId,
    editionId,
    siblingId,
    get,
    put,
    setting,
    stableGraph,
    async close() {
      vi.restoreAllMocks();
      await runtime.stop();
      await app.close();
      await ctx.cleanup();
      if (
        !path.isAbsolute(dir) ||
        path.dirname(dir) !== parent ||
        !path.basename(dir).startsWith("mediarr-audiobook-subtitle-") ||
        lstatSync(dir).isSymbolicLink() ||
        realpathSync(dir) !== dir
      )
        throw new Error("Unsafe subtitle fixture cleanup");
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

it("saves, clears and reloads reviewed subtitle metadata without changing placed import evidence", async () => {
  const f = await fixture();
  try {
    const before = await f.stableGraph();
    const initial = await f.get();
    expect(initial.statusCode, initial.body).toBe(200);
    expect(Object.keys(initial.json()).sort()).toEqual(
      ["editionId", "workIdentityId", "subtitle", "locked", "revision"].sort()
    );
    expect(initial.json()).toMatchObject({
      editionId: f.editionId,
      workIdentityId: f.workId,
      subtitle: "Original subtitle",
      locked: false,
    });
    const saved = await f.put(initial.json().revision, "  Reviewed subtitle  ");
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({ subtitle: "Reviewed subtitle", locked: true });
    expect((await f.get()).json()).toEqual(saved.json());
    expect(JSON.parse((await f.repo.getEditionRow(f.editionId))!.manual_locks)).toEqual([
      "publisher",
      "narrators",
      "subtitle",
    ]);
    expect((await f.put(initial.json().revision, "Stale subtitle")).statusCode).toBe(409);
    const cleared = await f.put(saved.json().revision, null);
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(cleared.json()).toMatchObject({ subtitle: null, locked: true });
    expect((await f.get()).json()).toEqual(cleared.json());
    expect((await f.repo.getEditionRow(f.siblingId))!.subtitle).toBe("Sibling subtitle");
    expect(await f.stableGraph()).toEqual(before);
  } finally {
    await f.close();
  }
}, 30_000);

it("allows subtitle editing after a real completed original import with retained sidecars", async () => {
  const f = await fixture(true);
  try {
    const before = await f.stableGraph();
    const review = await f.get();
    expect(review.statusCode, review.body).toBe(200);
    const result = await f.put(review.json().revision, "Sidecar-safe subtitle");
    expect(result.statusCode, result.body).toBe(200);
    expect(await f.stableGraph()).toEqual(before);
  } finally {
    await f.close();
  }
}, 30_000);

it.each(
  ([1, 2] as const).flatMap((grant) =>
    (["role", "disabled", "revoked", "expired", "other-actor", "Observe"] as const).map(
      (change) => ({ grant, change })
    )
  )
)(
  "rolls back subtitle and real grant $grant DML after signed-session/runtime $change loss",
  async ({ grant, change }) => {
    const f = await fixture();
    try {
      const reviewed = await f.get();
      expect(reviewed.statusCode, reviewed.body).toBe(200);
      const before = await f.stableGraph(),
        editionBefore = await f.repo.getEditionRow(f.editionId);
      const actor = await f.db
        .selectFrom("users")
        .selectAll()
        .where("username", "=", "admin")
        .executeTakeFirstOrThrow();
      const session = await f.db
        .selectFrom("sessions")
        .selectAll()
        .where("user_id", "=", actor.id)
        .executeTakeFirstOrThrow();
      const otherId = randomUUID();
      if (change === "other-actor")
        await f.db
          .insertInto("users")
          .values({ ...actor, id: otherId, username: `other-${otherId}` })
          .execute();
      const original = f.runtime.authorizeDatabaseMutation;
      let grants = 0;
      vi.spyOn(f.runtime, "authorizeDatabaseMutation").mockImplementation(async (trx, op) => {
        const cap = await original(trx, op);
        if (op === "audiobooks.edition.subtitle.edit" && ++grants === grant) {
          expect(cap).not.toBeNull();
          expect(trx.isTransaction).toBe(true);
          if (change === "role")
            await trx
              .updateTable("users")
              .set({ role: "user" })
              .where("id", "=", actor.id)
              .execute();
          if (change === "disabled")
            await trx
              .updateTable("users")
              .set({ disabled_at: nowIso() })
              .where("id", "=", actor.id)
              .execute();
          if (change === "revoked")
            await trx.deleteFrom("sessions").where("token_hash", "=", session.token_hash).execute();
          if (change === "expired")
            await trx
              .updateTable("sessions")
              .set({ expires_at: "2000-01-01T00:00:00.000Z" })
              .where("token_hash", "=", session.token_hash)
              .execute();
          if (change === "other-actor")
            await trx
              .updateTable("sessions")
              .set({ user_id: otherId })
              .where("token_hash", "=", session.token_hash)
              .execute();
          if (change === "Observe")
            await trx
              .updateTable("app_settings")
              .set({ value: "1" })
              .where("key", "=", "runtime.denyAllSideEffects")
              .execute();
        }
        return cap;
      });
      const result = await f.put(reviewed.json().revision, "Not authorized");
      expect(grants).toBe(grant);
      expect(result.statusCode, result.body).toBe(403);
      expect(await f.repo.getEditionRow(f.editionId)).toEqual(editionBefore);
      expect(await f.stableGraph()).toEqual(before);
      expect(
        await f.db
          .selectFrom("users")
          .selectAll()
          .where("id", "=", actor.id)
          .executeTakeFirstOrThrow()
      ).toEqual(actor);
      expect(
        await f.db
          .selectFrom("sessions")
          .selectAll()
          .where("token_hash", "=", session.token_hash)
          .executeTakeFirstOrThrow()
      ).toEqual(session);
      expect(
        (
          await f.db
            .selectFrom("app_settings")
            .select("value")
            .where("key", "=", "runtime.denyAllSideEffects")
            .executeTakeFirstOrThrow()
        ).value
      ).toBe("0");
    } finally {
      await f.close();
    }
  },
  30_000
);

it("keeps a current locked no-op read-only, but never bypasses Observe", async () => {
  const f = await fixture();
  try {
    const current = await f.get();
    const saved = await f.put(current.json().revision, "Locked");
    expect(saved.statusCode, saved.body).toBe(200);
    const before = await f.stableGraph(),
      row = await f.repo.getEditionRow(f.editionId);
    const noop = await f.put(saved.json().revision, "Locked");
    expect(noop.statusCode).toBe(200);
    expect(noop.json()).toEqual(saved.json());
    expect(await f.repo.getEditionRow(f.editionId)).toEqual(row);
    expect(await f.stableGraph()).toEqual(before);
    await f.setting("runtime.denyAllSideEffects", "1");
    const blocked = await f.put(saved.json().revision, "Locked");
    expect([403, 503]).toContain(blocked.statusCode);
    expect(await f.repo.getEditionRow(f.editionId)).toEqual(row);
  } finally {
    await f.close();
  }
}, 30_000);

it("rejects strict malformed requests and nonexistent Editions without leaking private diagnostics", async () => {
  const f = await fixture();
  try {
    const current = await f.get(),
      before = await f.stableGraph(),
      row = await f.repo.getEditionRow(f.editionId);
    for (const payload of [
      { expectedRevision: current.json().revision, changes: {} },
      {
        expectedRevision: current.json().revision,
        changes: { subtitle: "Valid", publisher: "Not in scope" },
      },
      { expectedRevision: current.json().revision, changes: { subtitle: "Valid" }, extra: true },
      { expectedRevision: "invalid", changes: { subtitle: "Valid" } },
      ...["", " ", 7, "bad\nvalue", "bad\u0085value", "x".repeat(501), ` ${"x".repeat(500)} `].map(
        (subtitle) => ({ expectedRevision: current.json().revision, changes: { subtitle } })
      ),
    ]) {
      const response = await f.app.inject({
        method: "PUT",
        url: `/api/v1/audiobooks/${f.editionId}/subtitle-metadata`,
        headers: { cookie: f.cookie },
        payload,
      });
      expect(response.statusCode, response.body).toBe(400);
    }
    const missing = await f.app.inject({
      url: `/api/v1/audiobooks/${randomUUID()}/subtitle-metadata`,
      headers: { cookie: f.cookie },
    });
    expect(missing.statusCode).toBe(404);
    expect(await f.repo.getEditionRow(f.editionId)).toEqual(row);
    expect(await f.stableGraph()).toEqual(before);
  } finally {
    await f.close();
  }
}, 30_000);

it.each(["missing", "malformed", "oversized"] as const)(
  "closes subtitle writes when Observe evidence is %s",
  async (mode) => {
    const f = await fixture();
    try {
      const current = await f.get(),
        before = await f.stableGraph(),
        row = await f.repo.getEditionRow(f.editionId);
      if (mode === "missing")
        await f.db
          .deleteFrom("app_settings")
          .where("key", "=", "runtime.denyAllSideEffects")
          .execute();
      else
        await f.db
          .updateTable("app_settings")
          .set({ value: mode === "oversized" ? "private-" + "x".repeat(10000) : "unverified" })
          .where("key", "=", "runtime.denyAllSideEffects")
          .execute();
      const result = await f.put(current.json().revision, "Must remain closed");
      expect(result.statusCode, result.body).toBe(403);
      expect(result.body).not.toContain("private-");
      expect(await f.repo.getEditionRow(f.editionId)).toEqual(row);
      expect(await f.stableGraph()).toEqual(before);
    } finally {
      await f.close();
    }
  },
  30_000
);

it.each([
  "pending-original",
  "pending-generated",
  "unknown-purpose",
  "bad-payload",
  "missing-representation",
  "bad-journal-status",
  "bad-timestamp",
] as const)(
  "holds subtitle writes for actual retained import evidence changed to %s",
  async (change) => {
    const f = await fixture();
    try {
      const current = await f.get();
      const intent = await f.db
        .selectFrom("audiobook_import_fulfillments")
        .selectAll()
        .where("edition_identity_id", "=", f.editionId)
        .executeTakeFirstOrThrow();
      const parsed = JSON.parse(intent.payload);
      if (change === "pending-original" || change === "pending-generated")
        await f.db
          .updateTable("audiobook_import_fulfillments")
          .set({
            status: "pending",
            completed_at: null,
            ...(change === "pending-generated"
              ? { payload: JSON.stringify({ ...parsed, purpose: "generated-m4b" }) }
              : {}),
          })
          .where("plan_id", "=", intent.plan_id)
          .execute();
      if (change === "unknown-purpose")
        await f.db
          .updateTable("audiobook_import_fulfillments")
          .set({ payload: JSON.stringify({ ...parsed, purpose: "private-unsupported-purpose" }) })
          .where("plan_id", "=", intent.plan_id)
          .execute();
      if (change === "bad-payload")
        await f.db
          .updateTable("audiobook_import_fulfillments")
          .set({ payload: "private-malformed-json" })
          .where("plan_id", "=", intent.plan_id)
          .execute();
      if (change === "missing-representation")
        await f.db
          .updateTable("audiobook_import_fulfillments")
          .set({ representation_id: null })
          .where("plan_id", "=", intent.plan_id)
          .execute();
      if (change === "bad-journal-status")
        await f.db
          .updateTable("import_plans")
          .set({ status: "planned" })
          .where("id", "=", intent.plan_id)
          .execute();
      if (change === "bad-timestamp")
        await f.db
          .updateTable("audiobook_import_fulfillments")
          .set({ completed_at: "private-invalid-timestamp" })
          .where("plan_id", "=", intent.plan_id)
          .execute();
      const before = await f.stableGraph(),
        row = await f.repo.getEditionRow(f.editionId);
      const response = await f.put(current.json().revision, "Cannot strand an import");
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json().details).toEqual({ reason: "import-recovery-pending" });
      expect(response.body).not.toContain("private-");
      expect(await f.repo.getEditionRow(f.editionId)).toEqual(row);
      expect(await f.stableGraph()).toEqual(before);
    } finally {
      await f.close();
    }
  },
  30_000
);

it("revalidates the signed administrator before the final DB grant after a subtitle SQL trigger", async () => {
  const f = await fixture();
  try {
    const current = await f.get(),
      before = await f.stableGraph(),
      row = await f.repo.getEditionRow(f.editionId);
    const actor = await f.db
      .selectFrom("users")
      .selectAll()
      .where("username", "=", "admin")
      .executeTakeFirstOrThrow();
    await sql`create trigger subtitle_admin_drift after update of subtitle on audiobook_editions
      when new.identity_id = ${sql.lit(f.editionId)} begin update users set role = 'user' where id = ${sql.lit(actor.id)}; end`.execute(
      f.db
    );
    const grant = vi.spyOn(f.runtime, "authorizeDatabaseMutation");
    const response = await f.put(current.json().revision, "Cannot commit");
    expect(response.statusCode, response.body).toBe(403);
    expect(grant).toHaveBeenCalledTimes(1);
    expect(
      await f.db
        .selectFrom("users")
        .selectAll()
        .where("id", "=", actor.id)
        .executeTakeFirstOrThrow()
    ).toEqual(actor);
    expect(await f.repo.getEditionRow(f.editionId)).toEqual(row);
    expect(await f.stableGraph()).toEqual(before);
  } finally {
    await f.close();
  }
}, 30_000);

it("rolls back raw metadata/identity trigger drift and final-grant pending-intent injection", async () => {
  const f = await fixture();
  try {
    const reviewed = await f.get(),
      before = await f.stableGraph(),
      row = await f.repo.getEditionRow(f.editionId);
    await sql`create trigger subtitle_api_kind_drift after update of subtitle on audiobook_editions
      when new.identity_id = ${sql.lit(f.editionId)} begin update media_identities set kind = 'work' where id = ${sql.lit(f.editionId)}; end`.execute(
      f.db
    );
    expect((await f.put(reviewed.json().revision, "Trigger cannot commit")).statusCode).toBe(409);
    expect(await f.repo.getEditionRow(f.editionId)).toEqual(row);
    expect(await f.stableGraph()).toEqual(before);
    await sql`drop trigger subtitle_api_kind_drift`.execute(f.db);
    const original = f.runtime.authorizeDatabaseMutation;
    let grants = 0;
    vi.spyOn(f.runtime, "authorizeDatabaseMutation").mockImplementation(async (trx, op) => {
      const cap = await original(trx, op);
      if (++grants === 2) {
        const id = randomUUID(),
          now = nowIso();
        await trx
          .insertInto("import_plans")
          .values({
            id,
            status: "planned",
            plan: "{}",
            op_count: 1,
            correlation_id: id,
            created_at: now,
            updated_at: now,
            completed_at: null,
            error: null,
          })
          .execute();
        await trx
          .insertInto("audiobook_import_fulfillments")
          .values({
            plan_id: id,
            edition_identity_id: f.editionId,
            payload: "{}",
            status: "pending",
            representation_id: null,
            created_at: now,
            completed_at: null,
          })
          .execute();
      }
      return cap;
    });
    expect((await f.put(reviewed.json().revision, "Intent cannot strand")).statusCode).toBe(409);
    expect(grants).toBe(2);
    expect(await f.repo.getEditionRow(f.editionId)).toEqual(row);
    expect(await f.stableGraph()).toEqual(before);
  } finally {
    await f.close();
  }
}, 30_000);
