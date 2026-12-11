import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sql, type Db } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { hasAudiobookJobHistory } from "./audiobookJobHistory.js";

let ctx: Awaited<ReturnType<typeof createSqliteTestDb>>, db: Db;
let editionId: string, otherId: string;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  db = ctx.handle.db;
  editionId = randomUUID();
  otherId = randomUUID();
});
afterEach(async () => ctx.cleanup());

async function job(
  options: {
    payload?: string;
    type?: string;
    resourceRef?: string | null;
    id?: string;
    status?: "queued" | "succeeded" | "failed" | "cancelled";
  } = {},
  connection = db
) {
  const id = options.id ?? randomUUID();
  await sql`insert into jobs (id, type, payload, status, priority, attempt, max_attempts,
    backoff_base_ms, run_at, queued_at, cancel_requested, correlation_id, resource_ref)
    values (${id}, ${options.type ?? "audiobooks.import"},
      ${options.payload ?? JSON.stringify({ editionId: otherId, sourceFiles: [] })},
      ${options.status ?? "queued"}, 0, 0, 3, 1000, '2026-10-17T00:00:00.000Z',
      '2026-10-17T00:00:00.000Z', 0, ${randomUUID()}, ${options.resourceRef ?? null})`.execute(
    connection
  );
}

it("returns false with no Audio history and ignores unrelated job namespaces", async () => {
  expect(await hasAudiobookJobHistory(db, editionId)).toBe(false);
  await job({ type: "music.import", payload: "{broken" });
  expect(await hasAudiobookJobHistory(db, editionId)).toBe(false);
});
it.each(["audiobooks.import", "audiobooks.m4b"])(
  "finds matching payload-only %s history",
  async (type) => {
    await job({ type, payload: JSON.stringify({ editionId }) });
    expect(await hasAudiobookJobHistory(db, editionId)).toBe(true);
  }
);
it.each(["queued", "succeeded", "failed", "cancelled"] as const)(
  "holds retained %s history",
  async (status) => {
    await job({ status, payload: JSON.stringify({ editionId }) });
    expect(await hasAudiobookJobHistory(db, editionId)).toBe(true);
  }
);
it.each(["audiobooks.import", "audiobooks.m4b"])(
  "allows valid unrelated %s scope",
  async (type) => {
    await job({ type, resourceRef: `audiobook-edition:${otherId}` });
    expect(await hasAudiobookJobHistory(db, editionId)).toBe(false);
  }
);
it.each([
  "{broken",
  "null",
  "[]",
  "42",
  '"text"',
  "{}",
  '{"editionId":null}',
  '{"editionId":42}',
  '{"editionId":{}}',
  '{"editionId":"not-a-uuid"}',
])("holds malformed or missing Edition scope %s", async (payload) => {
  await job({ payload });
  expect(await hasAudiobookJobHistory(db, editionId)).toBe(true);
});
it.each([false, true])(
  "rejects duplicate Edition keys even when values agree: %s",
  async (differs) => {
    await job({
      payload: `{"editionId":"${otherId}","editionId":"${differs ? editionId : otherId}"}`,
    });
    expect(await hasAudiobookJobHistory(db, editionId)).toBe(true);
  }
);
it("rejects an escaped duplicate editionId key", async () => {
  await job({ payload: `{"editionId":"${otherId}","edition\\u0049d":"${otherId}"}` });
  expect(await hasAudiobookJobHistory(db, editionId)).toBe(true);
});
it("does not mistake a nested or quoted Edition mention for a top-level scope", async () => {
  await job({
    payload: JSON.stringify({
      editionId: otherId,
      nested: { editionId },
      sourceFiles: [`/staging/${editionId}.mp3`],
    }),
  });
  expect(await hasAudiobookJobHistory(db, editionId)).toBe(false);
});
it("handles 4096 valid paths above 16 KiB without projecting their payload into JavaScript", async () => {
  const marker = "PRIVATE_SOURCE_MANIFEST";
  const payload = JSON.stringify({
    editionId: otherId,
    sourceFiles: Array.from({ length: 4096 }, (_, i) => `/staging/${marker}/${i}.mp3`),
  });
  expect(Buffer.byteLength(payload)).toBeGreaterThan(16384);
  await job({ payload });
  let results = 0;
  const observed = db.withPlugin({
    transformQuery(args) {
      return args.node;
    },
    async transformResult(args) {
      results++;
      const projected = JSON.stringify(args.result.rows);
      expect(projected).not.toContain(marker);
      expect(projected).not.toContain("sourceFiles");
      expect(Buffer.byteLength(projected)).toBeLessThan(1024);
      return args.result;
    },
  });
  expect(await hasAudiobookJobHistory(observed, editionId)).toBe(false);
  expect(results).toBeGreaterThan(0);
});
it.each(["audiobooks.unknown", "audiobooks.import.future", "audiobooks."])(
  "holds unknown Audio job type %s",
  async (type) => {
    await job({ type });
    expect(await hasAudiobookJobHistory(db, editionId)).toBe(true);
  }
);
it.each(["movie:foreign", "", "audiobook-edition:not-a-uuid"])(
  "holds inconsistent resource scope %j",
  async (resourceRef) => {
    await job({ resourceRef });
    expect(await hasAudiobookJobHistory(db, editionId)).toBe(true);
  }
);
it("holds a canonical row reference that disagrees with its payload", async () => {
  await job({ resourceRef: `audiobook-edition:${randomUUID()}` });
  expect(await hasAudiobookJobHistory(db, editionId)).toBe(true);
});
it("preserves exact canonical resource history in other job types", async () => {
  await job({
    type: "acquire.search",
    resourceRef: `audiobook-edition:${editionId}`,
    payload: "{}",
  });
  expect(await hasAudiobookJobHistory(db, editionId)).toBe(true);
});
it.each(["id", "type", "resourceRef", "editionId"])("holds oversized %s scope", async (field) => {
  await job({
    ...(field === "id" ? { id: "x".repeat(201) } : {}),
    ...(field === "type" ? { type: `audiobooks.${"x".repeat(128)}` } : {}),
    ...(field === "resourceRef" ? { resourceRef: "x".repeat(257) } : {}),
    ...(field === "editionId" ? { payload: JSON.stringify({ editionId: "x".repeat(4096) }) } : {}),
  });
  expect(await hasAudiobookJobHistory(db, editionId)).toBe(true);
});
it("holds over-budget payloads without trying to parse them", async () => {
  const payload = JSON.stringify({ editionId: otherId, padding: "x".repeat(32 * 1024 * 1024) });
  await job({ payload });
  expect(await hasAudiobookJobHistory(db, editionId)).toBe(true);
});
it.each(["match", "ambiguous", "unrelated"])(
  "continues after a full first page to a late %s job",
  async (mode) => {
    await db.transaction().execute(async (trx) => {
      for (let i = 0; i < 257; i++) await job({ id: `job-${String(i).padStart(4, "0")}` }, trx);
      await job(
        {
          id: "job-9999",
          payload:
            mode === "ambiguous"
              ? "{}"
              : JSON.stringify({ editionId: mode === "match" ? editionId : otherId }),
        },
        trx
      );
    });
    expect(await hasAudiobookJobHistory(db, editionId)).toBe(mode !== "unrelated");
  }
);
it("holds invalid target Edition IDs", async () => {
  expect(await hasAudiobookJobHistory(db, "not-an-id")).toBe(true);
});
it("bounds UTF-8 scope bytes rather than character count", async () => {
  await job({ resourceRef: "\u00e9".repeat(129) });
  expect(await hasAudiobookJobHistory(db, editionId)).toBe(true);
});
it("holds a non-advancing projected cursor instead of looping or truncating", async () => {
  await db.transaction().execute(async (trx) => {
    for (let i = 0; i < 129; i++) await job({ id: `job-${String(i).padStart(4, "0")}` }, trx);
  });
  let pages = 0;
  const observed = db.withPlugin({
    transformQuery(args) {
      return args.node;
    },
    async transformResult(args) {
      pages++;
      if (pages === 2)
        return {
          ...args.result,
          rows: args.result.rows.map((row) => ({ ...row, id: "job-0127" })),
        };
      return args.result;
    },
  });
  expect(await hasAudiobookJobHistory(observed, editionId)).toBe(true);
  expect(pages).toBe(2);
});
