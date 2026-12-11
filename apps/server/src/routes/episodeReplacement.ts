import { addBlocklistEntry, BlocklistError } from "@mediarr/acquisition";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { loadDefaultPolicy } from "../services/policy.js";
import type { Runtime } from "../services/runtime.js";

/** FS092: why an episode's current file should be replaced. */
export const EPISODE_REPLACEMENT_REASONS = ["damaged", "wrong_language", "bad_sync", "other"] as const;
export type EpisodeReplacementReason = (typeof EPISODE_REPLACEMENT_REASONS)[number];

const REASON_TEXT: Record<EpisodeReplacementReason, string> = {
  damaged: "Replaced: damaged file",
  wrong_language: "Replaced: wrong language",
  bad_sync: "Replaced: bad sync",
  other: "Replaced by operator",
};

const params = z.object({ id: z.string().uuid(), episodeId: z.string().uuid() }).strict();
const body = z
  .object({
    reason: z.enum(EPISODE_REPLACEMENT_REASONS),
    note: z
      .string()
      .trim()
      .max(300)
      .regex(/^[^\u0000-\u001f\u007f-\u009f]*$/)
      .optional(),
  })
  .strict();

/** Grab statuses that delivered bytes for the episode: the release behind the current file. */
const DELIVERED = ["imported", "completed"] as const;

/**
 * FS092 — replace an episode with a reason. Composes existing paths only: the reason is recorded
 * as an event on the episode, the release that delivered the current file (when one is recorded)
 * goes on the blocklist with that reason, and the shared policy-aware acquisition runs a new search.
 * The current file is never deleted here; the regular import/upgrade path decides what happens to
 * it when a better release arrives. Observe/deny-all refuses the route centrally.
 */
export function registerEpisodeReplacementRoutes(app: FastifyInstance, db: Db, runtime: Runtime) {
  app.post(
    "/series/:id/episodes/:episodeId/replacement",
    { schema: { params, body, tags: ["library"] } },
    async (req) => {
      const actor = requireAdmin(req);
      const { id, episodeId } = req.params as z.infer<typeof params>;
      const input = req.body as z.infer<typeof body>;
      const episode = await db
        .selectFrom("episodes")
        .select(["identity_id"])
        .where("identity_id", "=", episodeId)
        .where("series_identity_id", "=", id)
        .executeTakeFirst();
      if (!episode)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.series_not_found_cce9123366"),
          404
        );
      const resourceRef = `episode:${episodeId}`;
      const reasonText = input.note
        ? `${REASON_TEXT[input.reason]} — ${input.note}`
        : REASON_TEXT[input.reason];
      const grab = await db
        .selectFrom("grabs")
        .select(["id", "release_title"])
        .where("resource_ref", "=", resourceRef)
        .where("status", "in", [...DELIVERED])
        .orderBy("grabbed_at", "desc")
        .orderBy("id", "desc")
        .executeTakeFirst();
      let blocked: { id: string; releaseTitle: string; created: boolean } | null = null;
      if (grab) {
        try {
          const entry = await addBlocklistEntry(db, {
            grabId: grab.id,
            reason: reasonText,
            actor: actor.id,
          });
          blocked = { id: entry.id, releaseTitle: grab.release_title, created: entry.created };
          await runtime.events.append("acquisition.blocklist.added", {
            correlationId: req.id,
            payload: { id: entry.id, created: entry.created, by: actor.id },
          });
        } catch (error) {
          if (!(error instanceof BlocklistError)) throw error;
        }
      }
      await runtime.events.append("episode.replacement.requested", {
        correlationId: req.id,
        resourceRef,
        payload: {
          reason: input.reason,
          note: input.note ?? null,
          blockedReleaseTitle: blocked?.releaseTitle ?? null,
          by: actor.id,
        },
      });
      await runtime.prepareIndexers();
      const policy = await loadDefaultPolicy(db);
      const { perSlot } = await runtime.orchestrator.acquireItem(resourceRef, policy, {
        trigger: "interactive",
        correlationId: req.id,
      });
      return {
        reason: input.reason,
        blocked,
        grabbed: perSlot.some((slot) => slot.result.grabbed),
        perSlot,
      };
    }
  );
}
