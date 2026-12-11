import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * Desired state, drift and rollback (§26–§33).
 *
 * A guide-driven format set is edited from both ends — upstream keeps publishing, and the operator
 * keeps tuning. The failure this exists to prevent is the QUIET one, so the tests are about what
 * must never happen silently:
 *
 *  - a resync must not overwrite a deliberate local edit without saying so;
 *  - a source dropping an item must not delete something a profile still scores on;
 *  - "someone edited this here" and "upstream has something newer" must never be confused;
 *  - moving the pin must not apply anything by itself.
 */

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let sourceId: string;

const FORMAT_A = {
  name: "x265 (HD)",
  spec: { conditions: [{ type: "title", patterns: ["x265"], negate: false }] },
  trashId: "trash-a",
};
const FORMAT_B = {
  name: "Bad Dual Groups",
  spec: { conditions: [{ type: "releaseGroup", patterns: ["BADGROUP"], negate: false }] },
  trashId: "trash-b",
};

async function post(url: string, payload: unknown) {
  return app.inject({ method: "POST", url, headers: { cookie }, payload: payload as object });
}

async function pin(id: string, revision: string | null) {
  return app.inject({
    method: "PUT",
    url: `/api/v1/policy/sources/${id}/pin`,
    headers: { cookie },
    payload: { revision },
  });
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-desired-"));
  dbCtx = await createSqliteTestDb();
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  app = await buildApp({
    config: loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: tmp,
      MEDIARR_LOG_LEVEL: "error",
    }),
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(async () => {
  await dbCtx.handle.db.deleteFrom("managed_items").execute();
  await dbCtx.handle.db.deleteFrom("policy_sources").execute();
  await dbCtx.handle.db.deleteFrom("custom_formats").execute();
  const created = await post("/api/v1/policy/sources", {
    name: "TRaSH",
    url: "https://guides.example.test/trash.json",
    pinnedRevision: "2026.08.01",
  });
  sourceId = created.json<{ id: string }>().id;
});

describe("desired state", () => {
  it("never returns credentials embedded in a configured source URL", async () => {
    const created = await post("/api/v1/policy/sources", {
      name: "Signed private source",
      url: "https://operator:SOURCE_PASSWORD@guides.example.test/private.json?token=SOURCE_TOKEN&revision=1",
    });
    expect(created.statusCode).toBe(201);
    const createdId = created.json<{ id: string }>().id;
    await dbCtx.handle.db
      .updateTable("policy_sources")
      .set({
        last_error:
          "fetch https://operator:ERROR_PASSWORD@guides.example.test/private.json?token=ERROR_TOKEN failed",
      })
      .where("id", "=", createdId)
      .execute();

    const response = await app.inject({
      method: "GET",
      url: "/api/v1/policy/sources",
      headers: { cookie },
    });
    const source = response
      .json<{ sources: { name: string; url: string | null; lastError: string | null }[] }>()
      .sources.find((candidate) => candidate.name === "Signed private source")!;
    expect(source.url).toContain("guides.example.test/private.json");
    expect(source.url).not.toContain("SOURCE_PASSWORD");
    expect(source.url).not.toContain("SOURCE_TOKEN");
    expect(source.url).toContain("[REDACTED]");
    expect(source.lastError).toContain("guides.example.test/private.json");
    expect(source.lastError).not.toContain("ERROR_PASSWORD");
    expect(source.lastError).not.toContain("ERROR_TOKEN");
    expect(source.lastError).toContain("[REDACTED]");
  });

  it("previews without writing anything", async () => {
    const preview = await post(`/api/v1/policy/sources/${sourceId}/preview`, {
      revision: "2026.08.01",
      formats: [FORMAT_A, FORMAT_B],
    });
    expect(preview.statusCode).toBe(200);
    const previewBody = preview.json<{ summary: { add: number }; contentHash: string }>();
    expect(previewBody.summary.add).toBe(2);
    expect(previewBody.contentHash).toMatch(/^[0-9a-f]{64}$/);

    const reordered = await post(`/api/v1/policy/sources/${sourceId}/preview`, {
      revision: "2026.08.01",
      formats: [FORMAT_B, FORMAT_A],
    });
    expect(reordered.json<{ contentHash: string }>().contentHash).toBe(previewBody.contentHash);

    const changed = await post(`/api/v1/policy/sources/${sourceId}/preview`, {
      revision: "2026.08.01",
      formats: [
        {
          ...FORMAT_A,
          spec: { conditions: [{ type: "title", patterns: ["x265", "HEVC"], negate: false }] },
        },
        FORMAT_B,
      ],
    });
    expect(changed.json<{ contentHash: string }>().contentHash).not.toBe(previewBody.contentHash);

    const state = await app.inject({
      method: "GET",
      url: "/api/v1/policy/desired-state",
      headers: { cookie },
    });
    // preview must not have created anything
    expect(state.json<{ items: unknown[] }>().items).toEqual([]);
  });

  it("rejects preview and sync when a client revision does not match the stored pin", async () => {
    for (const action of ["preview", "sync"] as const) {
      const response = await post(`/api/v1/policy/sources/${sourceId}/${action}`, {
        revision: "2026.09.01",
        formats: [FORMAT_A],
      });
      expect(response.statusCode).toBe(409);
      expect(response.json<{ code: string; details: { pinnedRevision: string } }>()).toMatchObject({
        code: "CONFLICT",
        details: { pinnedRevision: "2026.08.01" },
      });
    }

    const state = await app.inject({
      method: "GET",
      url: "/api/v1/policy/desired-state",
      headers: { cookie },
    });
    expect(state.json<{ items: unknown[] }>().items).toEqual([]);
  });

  it("rejects duplicate incoming identities before preview or sync can write", async () => {
    const cases = [
      {
        field: "name",
        formats: [FORMAT_A, { ...FORMAT_B, name: FORMAT_A.name }],
      },
      {
        field: "trashId",
        formats: [FORMAT_A, { ...FORMAT_B, trashId: FORMAT_A.trashId }],
      },
    ] as const;

    for (const { field, formats } of cases) {
      for (const action of ["preview", "sync"] as const) {
        const response = await post(`/api/v1/policy/sources/${sourceId}/${action}`, {
          revision: "2026.08.01",
          formats,
        });
        expect(response.statusCode).toBe(400);
        expect(response.json<{ code: string; details: { field: string } }>()).toMatchObject({
          code: "VALIDATION_FAILED",
          details: { field },
        });
      }
    }

    const [formats, managed, source] = await Promise.all([
      dbCtx.handle.db.selectFrom("custom_formats").select("id").execute(),
      dbCtx.handle.db.selectFrom("managed_items").select("id").execute(),
      dbCtx.handle.db
        .selectFrom("policy_sources")
        .select(["last_synced_revision", "last_synced_at"])
        .where("id", "=", sourceId)
        .executeTakeFirstOrThrow(),
    ]);
    expect(formats).toEqual([]);
    expect(managed).toEqual([]);
    expect(source).toMatchObject({ last_synced_revision: null, last_synced_at: null });
  });

  it("uses the stored pin for explicit null and omitted revisions", async () => {
    const preview = await post(`/api/v1/policy/sources/${sourceId}/preview`, {
      revision: null,
      formats: [FORMAT_A],
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json<{ toRevision: string | null }>().toRevision).toBe("2026.08.01");

    const sync = await post(`/api/v1/policy/sources/${sourceId}/sync`, {
      formats: [FORMAT_A],
    });
    expect(sync.statusCode).toBe(200);
    expect(sync.json<{ toRevision: string | null }>().toRevision).toBe("2026.08.01");

    const [source, managed] = await Promise.all([
      dbCtx.handle.db
        .selectFrom("policy_sources")
        .select("last_synced_revision")
        .where("id", "=", sourceId)
        .executeTakeFirstOrThrow(),
      dbCtx.handle.db
        .selectFrom("managed_items")
        .select("revision")
        .where("source_id", "=", sourceId)
        .executeTakeFirstOrThrow(),
    ]);
    expect(source.last_synced_revision).toBe("2026.08.01");
    expect(managed.revision).toBe("2026.08.01");
  });

  it("keeps preview available in SHADOW_OBSERVE while sync is server-side EFFECT_DENIED", async () => {
    await runtime.mode.setObserve(true);
    try {
      const definitions = { revision: "2026.08.01", formats: [FORMAT_A] };
      const preview = await post(`/api/v1/policy/sources/${sourceId}/preview`, definitions);
      expect(preview.statusCode).toBe(200);
      expect(preview.json<{ summary: { add: number } }>().summary.add).toBe(1);

      const sync = await post(`/api/v1/policy/sources/${sourceId}/sync`, definitions);
      expect(sync.statusCode).toBe(503);
      expect(sync.json<{ code: string }>().code).toBe("EFFECT_DENIED");

      const state = await app.inject({
        method: "GET",
        url: "/api/v1/policy/desired-state",
        headers: { cookie },
      });
      expect(state.json<{ items: unknown[] }>().items).toEqual([]);
    } finally {
      await runtime.mode.setObserve(false);
    }
  });

  it("applies a sync and then reports IN_SYNC", async () => {
    const sync = await post(`/api/v1/policy/sources/${sourceId}/sync`, {
      revision: "2026.08.01",
      formats: [FORMAT_A, FORMAT_B],
    });
    expect(sync.statusCode).toBe(200);
    const state = await app.inject({
      method: "GET",
      url: "/api/v1/policy/desired-state",
      headers: { cookie },
    });
    const body = state.json<{ items: { name: string; status: string; revision: string }[] }>();
    expect(body.items).toHaveLength(2);
    expect(body.items.every((i) => i.status === "IN_SYNC")).toBe(true);
    expect(body.items[0]!.revision).toBe("2026.08.01");
  });

  it("distinguishes a LOCAL edit from an upstream change", async () => {
    await post(`/api/v1/policy/sources/${sourceId}/sync`, {
      revision: "2026.08.01",
      formats: [FORMAT_A],
    });
    // someone edits the live format directly (the Config Studio, an import, a script)
    await dbCtx.handle.db
      .updateTable("custom_formats")
      .set({
        spec: JSON.stringify({
          conditions: [{ type: "title", patterns: ["x265", "HEVC"], negate: false }],
        }),
      })
      .where("name", "=", FORMAT_A.name)
      .execute();

    const state = await app.inject({
      method: "GET",
      url: "/api/v1/policy/desired-state",
      headers: { cookie },
    });
    const item = state.json<{ items: { name: string; status: string; detail: string }[] }>()
      .items[0]!;
    expect(item.status).toBe("DRIFTED");
    // the distinction is the point: this is "edited here", not "upstream moved"
    expect(item.detail).toMatch(/edited here/i);
  });

  it("warns that applying an upstream update would discard a local edit", async () => {
    await post(`/api/v1/policy/sources/${sourceId}/sync`, {
      revision: "2026.08.01",
      formats: [FORMAT_A],
    });
    await dbCtx.handle.db
      .updateTable("custom_formats")
      .set({
        spec: JSON.stringify({
          conditions: [{ type: "title", patterns: ["LOCAL-ONLY"], negate: false }],
        }),
      })
      .where("name", "=", FORMAT_A.name)
      .execute();

    await pin(sourceId, "2026.09.01");

    const preview = await post(`/api/v1/policy/sources/${sourceId}/preview`, {
      revision: "2026.09.01",
      formats: [
        {
          ...FORMAT_A,
          spec: { conditions: [{ type: "title", patterns: ["x265", "x.265"], negate: false }] },
        },
      ],
    });
    const entry = preview.json<{ entries: { action: string; reason: string }[] }>().entries[0]!;
    expect(entry.action).toBe("update");
    // it must SAY that the local edit is about to be lost
    expect(entry.reason).toMatch(/discard the local edit/i);
  });

  it("never overwrites an item the operator has taken ownership of", async () => {
    await post(`/api/v1/policy/sources/${sourceId}/sync`, {
      revision: "2026.08.01",
      formats: [FORMAT_A],
    });
    await app.inject({
      method: "PUT",
      url: `/api/v1/policy/desired-state/${encodeURIComponent(FORMAT_A.name)}/mode`,
      headers: { cookie },
      payload: { mode: "override", reason: "tuned for my remuxes" },
    });

    const upstream = {
      ...FORMAT_A,
      spec: { conditions: [{ type: "title", patterns: ["UPSTREAM"], negate: false }] },
    };
    await pin(sourceId, "2026.09.01");
    const sync = await post(`/api/v1/policy/sources/${sourceId}/sync`, {
      revision: "2026.09.01",
      formats: [upstream],
    });
    const entry = sync.json<{ entries: { action: string; reason: string }[] }>().entries[0]!;
    expect(entry.action).toBe("skip-override");
    // and the reason the operator gave is what they are shown, not a generic message
    expect(entry.reason).toMatch(/tuned for my remuxes/);

    const live = await dbCtx.handle.db
      .selectFrom("custom_formats")
      .select(["spec"])
      .where("name", "=", FORMAT_A.name)
      .executeTakeFirst();
    expect(live!.spec).not.toContain("UPSTREAM");
  });

  it("deprecates rather than deletes an item the source dropped", async () => {
    await post(`/api/v1/policy/sources/${sourceId}/sync`, {
      revision: "2026.08.01",
      formats: [FORMAT_A, FORMAT_B],
    });
    await pin(sourceId, "2026.09.01");
    const sync = await post(`/api/v1/policy/sources/${sourceId}/sync`, {
      revision: "2026.09.01",
      formats: [FORMAT_A],
    });
    const dropped = sync
      .json<{ entries: { name: string; action: string; reason: string }[] }>()
      .entries.find((e) => e.name === FORMAT_B.name)!;
    expect(dropped.action).toBe("deprecate");
    expect(dropped.reason).toMatch(/profiles accept/i);

    // the format is still there — deleting it would change what the library accepts
    const stillLive = await dbCtx.handle.db
      .selectFrom("custom_formats")
      .select(["name"])
      .where("name", "=", FORMAT_B.name)
      .executeTakeFirst();
    expect(stillLive).toBeTruthy();

    const state = await app.inject({
      method: "GET",
      url: "/api/v1/policy/desired-state",
      headers: { cookie },
    });
    const item = state
      .json<{ items: { name: string; status: string }[] }>()
      .items.find((i) => i.name === FORMAT_B.name)!;
    expect(item.status).toBe("DEPRECATED");
  });

  it("refuses to silently take over a local format with the same name", async () => {
    // the operator made their own "x265 (HD)" before ever adding a source
    await pin(sourceId, "r1");
    await post(`/api/v1/policy/sources/${sourceId}/sync`, {
      revision: "r1",
      formats: [FORMAT_B],
    });
    await dbCtx.handle.db
      .insertInto("custom_formats")
      .values({
        id: "local-1",
        name: FORMAT_A.name,
        spec: JSON.stringify({
          conditions: [{ type: "title", patterns: ["MINE"], negate: false }],
        }),
        media_domains: null,
        trash_id: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      } as never)
      .execute();

    await pin(sourceId, "r2");
    const preview = await post(`/api/v1/policy/sources/${sourceId}/preview`, {
      revision: "r2",
      formats: [FORMAT_A, FORMAT_B],
    });
    const entry = preview
      .json<{ entries: { name: string; action: string; reason: string }[] }>()
      .entries.find((e) => e.name === FORMAT_A.name)!;
    // adoption is off by default, so the collision is reported rather than resolved for them
    expect(entry.action).toBe("skip-override");
    expect(entry.reason).toMatch(/already exists/i);
  });

  it("adopts an existing local format only when the source is told to", async () => {
    const created = await post("/api/v1/policy/sources", {
      name: "Adopting",
      autoAdopt: true,
    });
    const adoptingId = created.json<{ id: string }>().id;
    await dbCtx.handle.db
      .insertInto("custom_formats")
      .values({
        id: "local-2",
        name: FORMAT_A.name,
        spec: JSON.stringify({
          conditions: [{ type: "title", patterns: ["MINE"], negate: false }],
        }),
        media_domains: null,
        trash_id: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      } as never)
      .execute();

    await pin(adoptingId, "r1");
    const sync = await post(`/api/v1/policy/sources/${adoptingId}/sync`, {
      revision: "r1",
      formats: [FORMAT_A],
    });
    expect(sync.json<{ entries: { action: string }[] }>().entries[0]!.action).toBe("adopt");

    const state = await app.inject({
      method: "GET",
      url: "/api/v1/policy/desired-state",
      headers: { cookie },
    });
    const item = state
      .json<{ items: { name: string; status: string; sourceName: string | null }[] }>()
      .items.find((i) => i.name === FORMAT_A.name)!;
    expect(item.sourceName).toBe("Adopting");
  });

  it("accepting drift changes the baseline, not the item", async () => {
    await post(`/api/v1/policy/sources/${sourceId}/sync`, {
      revision: "2026.08.01",
      formats: [FORMAT_A],
    });
    const edited = JSON.stringify({
      conditions: [{ type: "title", patterns: ["x265", "MINE"], negate: false }],
    });
    await dbCtx.handle.db
      .updateTable("custom_formats")
      .set({ spec: edited })
      .where("name", "=", FORMAT_A.name)
      .execute();

    const accept = await post(
      `/api/v1/policy/desired-state/${encodeURIComponent(FORMAT_A.name)}/accept-drift`,
      {}
    );
    expect(accept.statusCode).toBe(200);

    const state = await app.inject({
      method: "GET",
      url: "/api/v1/policy/desired-state",
      headers: { cookie },
    });
    const item = state.json<{ items: { status: string }[] }>().items[0]!;
    // the item is unchanged; what changed is what drift is measured against
    expect(item.status).toBe("OVERRIDDEN");
    const live = await dbCtx.handle.db
      .selectFrom("custom_formats")
      .select(["spec"])
      .where("name", "=", FORMAT_A.name)
      .executeTakeFirst();
    expect(live!.spec).toBe(edited);
  });

  it("moving the pin applies nothing on its own", async () => {
    await post(`/api/v1/policy/sources/${sourceId}/sync`, {
      revision: "2026.08.01",
      formats: [FORMAT_A],
    });
    const pinned = await app.inject({
      method: "PUT",
      url: `/api/v1/policy/sources/${sourceId}/pin`,
      headers: { cookie },
      payload: { revision: "2026.09.01" },
    });
    expect(pinned.json<{ applied: boolean }>().applied).toBe(false);

    const sources = await app.inject({
      method: "GET",
      url: "/api/v1/policy/sources",
      headers: { cookie },
    });
    const source = sources.json<{
      sources: { pinnedRevision: string; lastSyncedRevision: string; pendingRevision: boolean }[];
    }>().sources[0]!;
    expect(source.pinnedRevision).toBe("2026.09.01");
    // what is RUNNING is still the previously applied revision, and the gap is visible
    expect(source.lastSyncedRevision).toBe("2026.08.01");
    expect(source.pendingRevision).toBe(true);
  });

  it("leaves formats nobody claims alone", async () => {
    await dbCtx.handle.db
      .insertInto("custom_formats")
      .values({
        id: "local-3",
        name: "My Own Thing",
        spec: JSON.stringify({
          conditions: [{ type: "title", patterns: ["MINE"], negate: false }],
        }),
        media_domains: null,
        trash_id: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      } as never)
      .execute();

    const state = await app.inject({
      method: "GET",
      url: "/api/v1/policy/desired-state",
      headers: { cookie },
    });
    const item = state.json<{ items: { name: string; status: string; detail: string }[] }>()
      .items[0]!;
    expect(item.status).toBe("UNMANAGED");
    expect(item.detail).toMatch(/never touched by a sync/i);
  });

  it("keeps desired-state management admin-only", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/policy/desired-state" });
    expect(res.statusCode).toBe(401);
  });
});
