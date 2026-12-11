import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { createSqliteDb, sql, type Db } from "@mediarr/database";
import {
  PolicyRepository,
  PolicyWriteConflict,
  withPolicyWrite,
  type PolicyScopeNode,
} from "./policy.js";

const entity: PolicyScopeNode = { scopeType: "entity", scopeId: "album-fixture" };
const other: PolicyScopeNode = { scopeType: "entity", scopeId: "other-fixture" };

function rejectAudit(db: Db, failAt = 1): Db {
  let audits = 0;
  return db.withPlugin({
    transformQuery({ node }) {
      if (
        node.kind === "InsertQueryNode" &&
        node.into?.table.identifier.name === "policy_revisions" &&
        ++audits === failAt
      )
        throw new Error("fixture audit failure");
      return node;
    },
    async transformResult({ result }) {
      return result;
    },
  });
}

async function inventory(db: Db) {
  return {
    assignments: await db.selectFrom("policy_assignments").selectAll().orderBy("id").execute(),
    revisions: await db.selectFrom("policy_revisions").selectAll().orderBy("id").execute(),
  };
}

for (const dialect of await testDialects())
  describe(`policy write admission [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let db: Db;
    beforeEach(async () => {
      ctx = await dialect.create();
      db = ctx.handle.db;
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    it.each(["create", "merge", "reset", "enable", "template"])(
      "rolls back %s if revision insertion fails",
      async (kind) => {
        const repo = new PolicyRepository(db);
        if (kind !== "create")
          await repo.setFields(entity, { minFormatTier: "lossless", retained: true });
        const template = await repo.createTemplate({
          name: "fixture",
          fields: { minFormatTier: "lossy" },
        });
        const before = await inventory(db);
        const failing = new PolicyRepository(rejectAudit(db));
        const write = () => {
          if (kind === "reset") return failing.resetField(entity, "minFormatTier");
          if (kind === "enable") return failing.setEnabled(entity, false);
          if (kind === "template") return failing.applyTemplate(entity, template);
          return failing.setFields(entity, { minFormatTier: "lossy" });
        };
        await expect(write()).rejects.toThrow("fixture audit failure");
        expect(await inventory(db)).toEqual(before);
      }
    );

    it("rolls back the complete bulk batch when its second audit fails", async () => {
      const before = await inventory(db);
      await expect(
        new PolicyRepository(rejectAudit(db, 2)).bulkAssign([entity, other], {
          requireComplete: true,
        })
      ).rejects.toThrow("fixture audit failure");
      expect(await inventory(db)).toEqual(before);
    });

    it("versions and audits enabled changes, but not no-ops or absent nodes", async () => {
      const repo = new PolicyRepository(db);
      const id = await repo.setFields(entity, { minFormatTier: "lossless" });
      const initial = await repo.effectiveFor({ domain: "music", entityId: entity.scopeId });
      await repo.setEnabled(entity, false);
      expect(
        (
          await db
            .selectFrom("policy_assignments")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirstOrThrow()
        ).version
      ).toBe(2);
      const disabled = await inventory(db);
      await repo.setEnabled(entity, false);
      await repo.setEnabled(other, false);
      expect(await inventory(db)).toEqual(disabled);
      await repo.setEnabled(entity, true);
      const final = await repo.effectiveFor({ domain: "music", entityId: entity.scopeId });
      expect(final.fields).toEqual(initial.fields);
      expect(final.policyVersion).not.toBe(initial.policyVersion);
      expect((await repo.revisions(id)).map((row) => row.version)).toEqual([3, 2, 1]);
    });

    it("preserves caller rollback for composed public writers", async () => {
      const before = await inventory(db);
      await expect(
        db.transaction().execute(async (trx) => {
          const repo = new PolicyRepository(trx);
          await repo.setFields(entity, { a: true });
          await repo.setEnabled(entity, false);
          await repo.bulkAssign([entity, other], { b: true });
          await repo.resetField(entity, "a");
          throw new Error("caller rollback");
        })
      ).rejects.toThrow("caller rollback");
      expect(await inventory(db)).toEqual(before);
    });

    it("shares one fence for nested admission and bulk/template writers", async () => {
      let locks = 0;
      const observed = db.withPlugin({
        transformQuery({ node }) {
          if (
            node.kind === "UpdateQueryNode" &&
            node.table?.kind === "TableNode" &&
            (node.table as { kind: "TableNode"; table: { identifier: { name: string } } }).table
              .identifier.name === "app_settings"
          )
            locks++;
          return node;
        },
        async transformResult({ result }) {
          return result;
        },
      });
      const template = await new PolicyRepository(db).createTemplate({
        name: "nested",
        fields: { x: 1 },
      });
      await observed.transaction().execute((trx) =>
        withPolicyWrite(trx, async (admitted) => {
          expect(admitted).toBe(trx);
          await withPolicyWrite(admitted, async (nested) => {
            expect(nested).toBe(trx);
            const repo = new PolicyRepository(nested);
            await repo.bulkAssign([entity, other], { a: true });
            await repo.applyTemplate(entity, template);
            await repo.resetField(entity, "a");
            await repo.setEnabled(entity, false, "fixture-actor");
          });
        })
      );
      expect(locks).toBe(1);
      const rows = await inventory(db);
      expect(rows.assignments).toHaveLength(2);
      expect(rows.revisions).toHaveLength(5);
      expect(rows.revisions.find((row) => row.actor === "fixture-actor")?.version).toBe(4);
    });

    it.each([entity, { scopeType: "global", scopeId: null } satisfies PolicyScopeNode])(
      "serializes absent scope creation: $scopeType",
      async (node) => {
        const repo = new PolicyRepository(db);
        await Promise.all([repo.setFields(node, { a: true }), repo.setFields(node, { b: true })]);
        const rows = await inventory(db);
        expect(rows.assignments).toHaveLength(1);
        expect(JSON.parse(rows.assignments[0]!.fields)).toEqual({ a: true, b: true });
        expect(rows.assignments[0]!.version).toBe(2);
        expect(rows.revisions).toHaveLength(2);
      }
    );

    it("does not retry a unique violation inside its caller transaction", async () => {
      let attempts = 0;
      const observed = db.withPlugin({
        transformQuery({ node }) {
          if (
            node.kind === "InsertQueryNode" &&
            node.into?.table.identifier.name === "policy_assignments"
          ) {
            attempts++;
            throw Object.assign(new Error("fixture unique conflict"), { code: "23505" });
          }
          return node;
        },
        async transformResult({ result }) {
          return result;
        },
      });
      await expect(
        observed
          .transaction()
          .execute((trx) => new PolicyRepository(trx).setFields(entity, { x: true }))
      ).rejects.toMatchObject({
        name: "PolicyWriteConflict",
        statusCode: 409,
        cause: { code: "23505" },
      });
      expect(attempts).toBe(1);
      expect(await inventory(db)).toEqual({ assignments: [], revisions: [] });
    });

    for (const kind of ["create", "merge", "reset", "enable", "bulk", "template"] as const) {
      it.skipIf(dialect.name !== "sqlite")(
        `takes SQLite admission before ${kind} reads, including caller transactions`,
        async () => {
          const repo = new PolicyRepository(db);
          if (kind !== "create") await repo.setFields(entity, { x: true });
          const template = await repo.createTemplate({ name: "race", fields: { y: true } });
          const files = await sql<{ name: string; file: string }>`pragma database_list`.execute(db);
          const second = createSqliteDb(files.rows.find((row) => row.name === "main")!.file);
          await sql`pragma busy_timeout = 0`.execute(second.db);
          let selected: object | undefined;
          let attempted = false;
          let refusal: unknown;
          const observed = db.withPlugin({
            transformQuery({ node, queryId }) {
              if (
                node.kind === "SelectQueryNode" &&
                node.from?.froms.some(
                  (from) =>
                    from.kind === "TableNode" &&
                    ["policy_assignments", "policy_templates"].includes(
                      (from as { kind: "TableNode"; table: { identifier: { name: string } } }).table
                        .identifier.name
                    )
                )
              )
                selected = queryId;
              return node;
            },
            async transformResult({ result, queryId }) {
              if (!attempted && queryId === selected) {
                attempted = true;
                try {
                  await new PolicyRepository(second.db).setFields(other, { competing: true });
                } catch (error) {
                  refusal = error;
                }
              }
              return result;
            },
          });
          try {
            await observed.transaction().execute(async (trx) => {
              const writer = new PolicyRepository(trx);
              if (kind === "reset") await writer.resetField(entity, "x");
              else if (kind === "enable") await writer.setEnabled(entity, false);
              else if (kind === "bulk") await writer.bulkAssign([entity, other], { z: true });
              else if (kind === "template") await writer.applyTemplate(entity, template);
              else await writer.setFields(entity, { y: true });
            });
            expect(attempted).toBe(true);
            expect(refusal).toBeInstanceOf(PolicyWriteConflict);
            expect(refusal).toMatchObject({ cause: { code: "SQLITE_BUSY" } });
            await new PolicyRepository(second.db).setFields(other, { competing: true });
            expect((await repo.resolveForChain([other])).fields.competing).toBe(true);
          } finally {
            await second.destroy();
          }
        }
      );
    }

    for (const isolation of ["repeatable read", "serializable"] as const) {
      it.skipIf(dialect.name !== "postgres")(
        `refuses PostgreSQL caller ${isolation} before assignment writes`,
        async () => {
          await expect(
            db
              .transaction()
              .setIsolationLevel(isolation)
              .execute((trx) => new PolicyRepository(trx).setFields(entity, { x: true }))
          ).rejects.toBeInstanceOf(PolicyWriteConflict);
          expect(await inventory(db)).toEqual({ assignments: [], revisions: [] });
        }
      );
    }

    for (const reviewedFirst of [true, false]) {
      it.skipIf(dialect.name !== "postgres")(
        `serializes reviewed absent-scope CAS with a generic writer (reviewed first: ${reviewedFirst})`,
        async () => {
          let release!: () => void;
          let ready!: () => void;
          let started!: () => void;
          let firstPid = 0;
          let secondPid = 0;
          const hold = new Promise<void>((resolve) => {
            release = resolve;
          });
          const locked = new Promise<void>((resolve) => {
            ready = resolve;
          });
          const competing = new Promise<void>((resolve) => {
            started = resolve;
          });
          const reviewed = (trx: Db) =>
            withPolicyWrite(trx, async (admitted) => {
              const repo = new PolicyRepository(admitted);
              if ((await repo.assignmentsForChain([entity])).length)
                throw new PolicyWriteConflict("stale absent review");
              await repo.setFields(entity, { reviewed: true });
            });
          const generic = (trx: Db) =>
            new PolicyRepository(trx).setFields(entity, { generic: true });
          const first = db
            .transaction()
            .execute(async (trx) => {
              await sql`set local statement_timeout = '15s'`.execute(trx);
              firstPid = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx))
                .rows[0]!.pid;
              await withPolicyWrite(trx, async (admitted) => {
                ready();
                await hold;
                if (reviewedFirst) await reviewed(admitted);
                else await generic(admitted);
              });
            })
            .then(
              () => null,
              (error: unknown) => {
                ready();
                return error;
              }
            );
          await locked;
          const second = db
            .transaction()
            .execute(async (trx) => {
              await sql`set local statement_timeout = '15s'`.execute(trx);
              secondPid = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx))
                .rows[0]!.pid;
              started();
              if (reviewedFirst) await generic(trx);
              else await reviewed(trx);
            })
            .then(
              () => null,
              (error: unknown) => {
                started();
                return error;
              }
            );
          await competing;
          let blocked = false;
          let observationError: unknown;
          try {
            const deadline = Date.now() + 10_000;
            while (Date.now() < deadline) {
              const result = await sql<{
                blocked: boolean;
              }>`select ${firstPid} = any(pg_blocking_pids(${secondPid})) as blocked`.execute(db);
              if (result.rows[0]?.blocked) {
                blocked = true;
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
          } catch (error) {
            observationError = error;
          } finally {
            release();
          }
          const [firstError, secondError] = await Promise.all([first, second]);
          if (observationError) throw observationError;
          expect(firstError).toBeNull();
          expect(blocked).toBe(true);
          if (reviewedFirst) expect(secondError).toBeNull();
          else expect(secondError).toBeInstanceOf(PolicyWriteConflict);
          expect((await new PolicyRepository(db).resolveForChain([entity])).fields).toEqual(
            reviewedFirst ? { reviewed: true, generic: true } : { generic: true }
          );
        },
        25_000
      );
    }
  });
