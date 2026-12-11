import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import { requireAdmin } from "../plugins/auth.js";

/**
 * ST004: prepare settings changes while Observe holds every mutation.
 * - Saving or discarding a draft writes ONLY the config_drafts table; it is a reviewed deny-all
 *   exemption (PLANNING_DRAFT) so preparation works during Observe.
 * - A draft applies nothing. The operator applies it later through the normal guarded route, with
 *   the revision the draft was made against, so a change made in between is a conflict, not lost.
 * - Only kinds without secrets are accepted: a draft payload is shown back to the browser.
 */
const DRAFT_KINDS = ["quality-profile"] as const;
const MAX_PAYLOAD_BYTES = 64 * 1024;

const saveSchema = z
  .object({
    kind: z.enum(DRAFT_KINDS),
    targetId: z.string().min(1).max(200),
    label: z.string().min(1).max(200),
    payload: z.record(z.string(), z.unknown()),
    baseRevision: z.string().max(100).nullable(),
  })
  .strict();
const idSchema = z.object({ id: z.string().uuid() }).strict();

export interface ConfigDraft {
  id: string;
  kind: (typeof DRAFT_KINDS)[number];
  targetId: string;
  label: string;
  payload: Record<string, unknown>;
  baseRevision: string | null;
  actor: { id: string; username: string | null } | null;
  createdAt: string;
  updatedAt: string;
}

/** A credential-shaped field never belongs in a draft, whatever the kind claims. */
const SECRET_FIELD = /(pass(word)?|secret|token|api[-_]?key|credential)/i;
function containsSecretField(value: unknown, depth = 0): boolean {
  if (depth > 6 || !value || typeof value !== "object") return false;
  return Object.entries(value as Record<string, unknown>).some(
    ([key, inner]) => SECRET_FIELD.test(key) || containsSecretField(inner, depth + 1)
  );
}

export function registerConfigDraftRoutes(app: FastifyInstance, db: Db): void {
  app.get("/config-drafts", { schema: { tags: ["settings"] } }, async (req) => {
    requireAdmin(req);
    const rows = await db
      .selectFrom("config_drafts as d")
      .leftJoin("users as u", "u.id", "d.actor_id")
      .select([
        "d.id",
        "d.kind",
        "d.target_id",
        "d.label",
        "d.payload",
        "d.base_revision",
        "d.actor_id",
        "u.username",
        "d.created_at",
        "d.updated_at",
      ])
      .where("d.state", "=", "draft")
      .orderBy("d.updated_at", "desc")
      .limit(100)
      .execute();
    const drafts: ConfigDraft[] = rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      targetId: row.target_id,
      label: row.label,
      payload: JSON.parse(row.payload) as Record<string, unknown>,
      baseRevision: row.base_revision,
      actor: row.actor_id ? { id: row.actor_id, username: row.username ?? null } : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
    return { drafts };
  });

  // Reviewed deny-all exemption (PLANNING_DRAFT): writes only config_drafts.
  app.post("/config-drafts", { schema: { body: saveSchema, tags: ["settings"] } }, async (req) => {
    const actor = requireAdmin(req);
    const body = req.body as z.infer<typeof saveSchema>;
    const payload = JSON.stringify(body.payload);
    if (Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES)
      throw new AppError(ErrorCode.VALIDATION_FAILED, "Draft is too large", 400);
    if (containsSecretField(body.payload))
      throw new AppError(ErrorCode.VALIDATION_FAILED, "Drafts never hold credentials", 400);
    const now = nowIso();
    // One open draft per target: saving again replaces it.
    const existing = await db
      .selectFrom("config_drafts")
      .select("id")
      .where("kind", "=", body.kind)
      .where("target_id", "=", body.targetId)
      .where("state", "=", "draft")
      .executeTakeFirst();
    if (existing) {
      await db
        .updateTable("config_drafts")
        .set({
          label: body.label,
          payload,
          base_revision: body.baseRevision,
          actor_id: actor.id,
          updated_at: now,
        })
        .where("id", "=", existing.id)
        .where("state", "=", "draft")
        .execute();
      return { id: existing.id, replaced: true };
    }
    const id = randomUUID();
    await db
      .insertInto("config_drafts")
      .values({
        id,
        actor_id: actor.id,
        kind: body.kind,
        target_id: body.targetId,
        label: body.label,
        payload,
        base_revision: body.baseRevision,
        state: "draft",
        created_at: now,
        updated_at: now,
        applied_at: null,
      })
      .execute();
    return { id, replaced: false };
  });

  // Reviewed deny-all exemption (PLANNING_DRAFT): discarding marks the draft row only.
  app.delete("/config-drafts/:id", { schema: { params: idSchema, tags: ["settings"] } }, async (req) => {
    requireAdmin(req);
    const { id } = req.params as z.infer<typeof idSchema>;
    const result = await db
      .updateTable("config_drafts")
      .set({ state: "discarded", updated_at: nowIso() })
      .where("id", "=", id)
      .where("state", "=", "draft")
      .executeTakeFirst();
    if (Number(result.numUpdatedRows) === 0) throw new AppError(ErrorCode.NOT_FOUND, "Draft not found", 404);
    return { id, state: "discarded" };
  });

  // NOT exempt: recording that a draft was applied happens after the guarded apply, outside Observe.
  app.post("/config-drafts/:id/applied", { schema: { params: idSchema, tags: ["settings"] } }, async (req) => {
    requireAdmin(req);
    const { id } = req.params as z.infer<typeof idSchema>;
    const now = nowIso();
    const result = await db
      .updateTable("config_drafts")
      .set({ state: "applied", applied_at: now, updated_at: now })
      .where("id", "=", id)
      .where("state", "=", "draft")
      .executeTakeFirst();
    if (Number(result.numUpdatedRows) === 0) throw new AppError(ErrorCode.NOT_FOUND, "Draft not found", 404);
    return { id, state: "applied" };
  });
}
