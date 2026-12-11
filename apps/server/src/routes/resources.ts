import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  clockTime,
  requestSchema_07875773e1,
  requestSchema_19261b862e,
  requestSchema_47968063ea,
  requestSchema_64cade6ff2,
  requestSchema_6a5b82db1c,
  requestSchema_75271b2af6,
  postResourcesImpactBodySchema,
  requestSchema_ef568b248e,
  workload,
} from "@mediarr/contracts/requests/resources";
import type { Db } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import { DEFAULT_POLICY, isSupportedTimeZone, type ResourcePolicy } from "@mediarr/jobs";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import type { Runtime } from "../services/runtime.js";

const workloadNames = [
  "interactive",
  "new-release",
  "import",
  "hunt",
  "upgrade",
  "archival",
  "enrichment",
  "integrity",
] as const;

const heavyWindow = z
  .object({
    start: clockTime,
    end: clockTime,
    workloads: z.array(z.enum(workloadNames)).min(1).max(8),
    /** A20 — IANA zone the window is evaluated in; absent = the server's local time zone. */
    timeZone: z.string().min(1).max(64).refine(isSupportedTimeZone, "Unknown time zone").optional(),
  })
  .strict()
  .refine((v) => v.start !== v.end, "Heavy window start and end must differ");
const policySchema = z
  .object({
    global: requestSchema_6a5b82db1c,
    workloads: z.record(z.enum(workloadNames), workload),
    pools: requestSchema_47968063ea,
    keyLimits: requestSchema_ef568b248e,
    windows: z.object({ heavy: heavyWindow.optional() }).strict(),
    aging: requestSchema_64cade6ff2,
  })
  .strict()
  .refine(
    (v) => v.global.reservedInteractive < v.global.maxConcurrent,
    "Reserve fewer interactive slots than total capacity so background jobs can run"
  );
const patchSchema = z
  .object({
    global: policySchema.shape.global.partial().optional(),
    workloads: z.partialRecord(z.enum(workloadNames), requestSchema_75271b2af6).optional(),
    pools: requestSchema_19261b862e,
    keyLimits: requestSchema_07875773e1,
    windows: policySchema.shape.windows.optional(),
    aging: policySchema.shape.aging.partial().optional(),
  })
  .strict();

function mergeResourcePolicy(
  base: ResourcePolicy,
  patch: z.infer<typeof patchSchema>
): ResourcePolicy {
  return {
    global: {
      maxConcurrent: patch.global?.maxConcurrent ?? base.global.maxConcurrent,
      reservedInteractive: patch.global?.reservedInteractive ?? base.global.reservedInteractive,
    },
    workloads: Object.fromEntries(
      workloadNames.map((name) => [
        name,
        Object.fromEntries(
          Object.entries({ ...base.workloads[name], ...patch.workloads?.[name] }).filter(
            ([, value]) => value != null
          )
        ),
      ])
    ) as ResourcePolicy["workloads"],
    pools: Object.fromEntries(
      Object.entries({ ...base.pools, ...patch.pools }).filter(([, value]) => value != null)
    ),
    keyLimits: Object.fromEntries(
      Object.entries({ ...base.keyLimits, ...patch.keyLimits }).filter(
        (entry): entry is [string, number] => entry[1] != null
      )
    ),
    windows: patch.windows
      ? patch.windows.heavy
        ? { heavy: patch.windows.heavy }
        : {}
      : base.windows,
    aging: {
      promoteAfterSeconds: patch.aging?.promoteAfterSeconds ?? base.aging.promoteAfterSeconds,
    },
  };
}

/**
 * Resource Governance API (M31). Read/update the configurable resource policy, inspect live resource
 * leases, see WHY queued jobs are waiting (explainability), and get an evidence-based impact estimate
 * for a large operation that clearly separates known / estimated / unknown.
 */
export function registerResourceRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  app.get("/resources/policy", { schema: { tags: ["resources"] } }, async () => ({
    policy: runtime.governor.policy(),
  }));

  /** Update the resource policy (partial-merge over defaults) and persist it. */
  app.put(
    "/resources/policy",
    {
      schema: {
        body: z.object({ policy: patchSchema, expectedPolicy: policySchema.optional() }).strict(),
        tags: ["resources"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { policy, expectedPolicy } = req.body as {
        policy: z.infer<typeof patchSchema>;
        expectedPolicy?: ResourcePolicy;
      };
      await db.transaction().execute(async (trx) => {
        const row = await trx
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", "resource.policy")
          .executeTakeFirst();
        const stored = row ? JSON.parse(row.value) : runtime.governor.policy();
        const full = policySchema.safeParse(stored);
        const current = full.success
          ? (full.data as ResourcePolicy)
          : mergeResourcePolicy(DEFAULT_POLICY, patchSchema.parse(stored));
        // The editor sends the exact loaded policy: do not overwrite another operator's changes.
        if (
          expectedPolicy &&
          JSON.stringify(policySchema.parse(current)) !== JSON.stringify(expectedPolicy)
        ) {
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.resource_policy_changed_reload_before_5e5808323f"),
            409
          );
        }
        const parsed = policySchema.safeParse(mergeResourcePolicy(current, policy));
        if (!parsed.success)
          throw new AppError(
            ErrorCode.VALIDATION_FAILED,
            parsed.error.issues.map((issue) => issue.message).join("; "),
            400
          );
        const value = JSON.stringify(parsed.data);
        const saved = row
          ? await trx
              .updateTable("app_settings")
              .set({ value, updated_at: nowIso() })
              .where("key", "=", "resource.policy")
              .where("value", "=", row.value)
              .returning("key")
              .executeTakeFirst()
          : await trx
              .insertInto("app_settings")
              .values({ key: "resource.policy", value, updated_at: nowIso() })
              .onConflict((oc) => oc.column("key").doNothing())
              .returning("key")
              .executeTakeFirst();
        if (!saved)
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.resource_policy_changed_reload_before_5e5808323f"),
            409
          );
      });
      await runtime.reloadResourcePolicy();
      return { policy: runtime.governor.policy() };
    }
  );

  /** Live resource leases — what is currently consuming capacity. */
  app.get("/resources/leases", { schema: { tags: ["resources"] } }, async () => ({
    leases: await runtime.governor.liveLeaseRows(),
  }));

  /** Queued jobs and WHY they are waiting (the Activity/Operations explainability surface). */
  app.get("/resources/waiting", { schema: { tags: ["resources"] } }, async () => {
    const rows = await db
      .selectFrom("jobs")
      .select(["id", "type", "workload", "waiting_reason", "queued_at", "priority"])
      .where("status", "=", "queued")
      .where("waiting_reason", "is not", null)
      .orderBy("queued_at")
      .limit(200)
      .execute();
    const delayed = await db
      .selectFrom("acquisition_delays")
      .select(["id", "resource_ref", "slot_key", "state", "next_at", "reason", "attempts"])
      .where("state", "in", ["pending", "running", "exhausted"])
      .orderBy("next_at")
      .limit(200)
      .execute();
    return { waiting: rows, delayed };
  });

  /**
   * Impact estimate for a large operation. The caller supplies what it KNOWS (discovered/present/…);
   * the response marks each figure as known / estimated / unknown — never a fake exact completion time.
   */
  app.post(
    "/resources/impact",
    {
      schema: {
        body: postResourcesImpactBodySchema,
        tags: ["resources"],
      },
    },
    async (req) => {
      const b = req.body as {
        operation: string;
        resourceClass: string;
        workload?: string;
        itemsDiscovered?: number;
        alreadyPresent?: number;
        representationsPerItem?: number;
        avgItemBytes?: number;
      };
      const planned =
        b.itemsDiscovered != null && b.alreadyPresent != null
          ? Math.max(0, b.itemsDiscovered - b.alreadyPresent)
          : null;
      const policy = runtime.governor.policy();
      const workload = b.workload ?? "archival";
      const concurrency =
        policy.workloads[workload as keyof typeof policy.workloads]?.concurrency ??
        policy.global.maxConcurrent;
      const storage =
        planned != null && b.avgItemBytes != null && b.representationsPerItem != null
          ? {
              value: planned * b.representationsPerItem * b.avgItemBytes,
              confidence: "estimated" as const,
            }
          : { value: null, confidence: "unknown" as const };
      return {
        operation: b.operation,
        itemsDiscovered: field(b.itemsDiscovered),
        alreadyPresent: field(b.alreadyPresent),
        plannedAcquisitions:
          planned != null
            ? { value: planned, confidence: "known" as const }
            : { value: null, confidence: "unknown" as const },
        representationsPerItem: field(b.representationsPerItem),
        resourceClass: b.resourceClass,
        concurrency: { value: concurrency, confidence: "known" as const },
        storageEstimateBytes: storage,
        completionTime: {
          value: null,
          confidence: "unknown" as const,
          note: "not estimated — depends on provider/network/disk throughput",
        },
      };
    }
  );
}

function field(v: number | undefined): { value: number | null; confidence: "known" | "unknown" } {
  return v != null ? { value: v, confidence: "known" } : { value: null, confidence: "unknown" };
}
