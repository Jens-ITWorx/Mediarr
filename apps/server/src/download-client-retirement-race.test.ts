import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { nowIso, sql } from "@mediarr/database";
import { createPostgresTestDb } from "@mediarr/database/testing";
import {
  downloadClientRetirementSnapshot,
  disableUnusedDownloadClient,
} from "./services/downloadClientRetirement.js";

// Separate PostgreSQL connections prove the client-row fence, rather than SQLite's single writer.
for (const competing of ["credentials", "adoption"] as const) {
  it.skipIf(!process.env["TEST_POSTGRES_URL"])(
    `rechecks ${competing} committed while retirement waits on the client lock`,
    async () => {
      const ctx = await createPostgresTestDb();
      if (!ctx) throw new Error("PostgreSQL fixture is required for this race");
      const db = ctx.handle.db;
      const id = randomUUID(),
        now = nowIso();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let ready!: () => void;
      const locked = new Promise<void>((resolve) => {
        ready = resolve;
      });
      let writer: Promise<unknown> | undefined;
      let retirement: Promise<unknown> | undefined;
      try {
        await db
          .insertInto("app_settings")
          .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: now })
          .onConflict((oc) => oc.column("key").doUpdateSet({
            value: (eb) => eb.ref("excluded.value"),
            updated_at: (eb) => eb.ref("excluded.updated_at"),
          }))
          .execute();
        await db
          .insertInto("download_clients")
          .values({
            id,
            name: "Fixture",
            kind: "deluge",
            enabled: 1,
            priority: 1,
            host: "fixture.invalid",
            port: 8112,
            use_ssl: 0,
            url_base: null,
            username: null,
            password: "old-fixture",
            api_key: null,
            category: null,
            settings: "{}",
            created_at: now,
            updated_at: now,
          })
          .execute();
        const snapshot = await downloadClientRetirementSnapshot(db, id);
        writer = db.transaction().execute(async (trx) => {
          await trx
            .updateTable("download_clients")
            .set({ enabled: sql.ref("enabled") })
            .where("id", "=", id)
            .execute();
          if (competing === "credentials") {
            await trx
              .updateTable("download_clients")
              .set({ password: "repaired-fixture" })
              .where("id", "=", id)
              .execute();
          } else {
            await trx
              .insertInto("grabs")
              .values({
                id: randomUUID(),
                download_client_id: id,
                release_title: "Fixture",
                status: "sent",
                grabbed_at: now,
                correlation_id: randomUUID(),
              })
              .execute();
          }
          ready();
          await held;
        });
        await locked;
        let finished = false;
        retirement = disableUnusedDownloadClient(
          db,
          id,
          snapshot.revision,
          randomUUID(),
          randomUUID()
        ).then(
          (value) => {
            finished = true;
            return { value };
          },
          (error: unknown) => {
            finished = true;
            return { error };
          }
        );
        // The competing transaction still holds its row, and its changes are not yet visible.
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(finished).toBe(false);
        release();
        await writer;
        const result = (await retirement) as { error?: { statusCode?: number; message?: string } };
        expect(result.error?.message).toMatch(
          competing === "credentials" ? /changed/ : /active_grabs/
        );
        expect(
          (
            await db
              .selectFrom("download_clients")
              .select("enabled")
              .where("id", "=", id)
              .executeTakeFirstOrThrow()
          ).enabled
        ).toBe(1);
        expect(
          await db
            .selectFrom("events")
            .select("id")
            .where("type", "=", "download_client.unused.disabled")
            .execute()
        ).toHaveLength(0);
      } finally {
        release?.();
        await Promise.allSettled([writer, retirement].filter((p): p is Promise<unknown> => !!p));
        await ctx.cleanup();
      }
    }
  );
}
