import { AppError, ErrorCode, type DownloadGlobalPauseRequest, type DownloadGlobalPauseReview } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { FastifyRequest } from "fastify";
import { requireAdmin } from "../plugins/auth.js";
import type { DownloadPauseControl } from "./downloadPauseControl.js";

/** One review covers at most this many active downloads (each is a live client read). */
export const GLOBAL_PAUSE_LIMIT = 100;

const status = (error: unknown) => (error instanceof AppError ? error.statusCode : 0);

/**
 * FE101 — "pause all downloads" / "resume all" as ONE reviewed action over the existing
 * per-download pause path. Nothing new reaches a client: the review is the per-download review
 * for every active grab, and apply replays exactly those reviews one by one through
 * DownloadPauseControl.apply (same identity proof, effect broker grant and Observe refusal).
 * It never removes a download. Private (adult) downloads outside the reader's scope are left out
 * of the review entirely, not even counted.
 */
export class DownloadGlobalPause {
  constructor(private readonly db: Db, private readonly control: Pick<DownloadPauseControl, "read" | "apply">) {}

  async review(req: FastifyRequest, action: "pause" | "resume"): Promise<DownloadGlobalPauseReview> {
    requireAdmin(req);
    const active = await this.db
      .selectFrom("grabs")
      .select(["id", "release_title"])
      .where("status", "in", ["sent", "downloading"])
      .where("download_client_id", "is not", null)
      .where("external_client_job_id", "is not", null)
      .orderBy("grabbed_at", "desc")
      .orderBy("id")
      .limit(GLOBAL_PAUSE_LIMIT + 1)
      .execute();
    const items: DownloadGlobalPauseReview["items"] = [];
    let notApplicable = 0;
    for (const grab of active.slice(0, GLOBAL_PAUSE_LIMIT)) {
      let read;
      try {
        read = await this.control.read(req, grab.id);
      } catch (error) {
        const code = status(error);
        if (code === 404) continue; // private or gone: never surfaced, never counted
        if (code === 403) throw error;
        notApplicable++; // the client state could not be read now
        continue;
      }
      if (read.action !== action || !read.snapshot) {
        notApplicable++;
        continue;
      }
      items.push({ grabId: grab.id, title: grab.release_title.slice(0, 1024), state: read.state, snapshot: read.snapshot, reviewedAt: read.reviewedAt });
    }
    return { action, items, notApplicable, truncated: active.length > GLOBAL_PAUSE_LIMIT };
  }

  async apply(req: FastifyRequest, input: DownloadGlobalPauseRequest) {
    requireAdmin(req);
    if (new Set(input.items.map((item) => item.grabId)).size !== input.items.length)
      throw new AppError(ErrorCode.VALIDATION_FAILED, "Each download may appear once", 400);
    const results: { grabId: string; outcome: "confirmed" | "unconfirmed" | "changed" }[] = [];
    for (const item of input.items) {
      try {
        const receipt = await this.control.apply(req, item.grabId, { action: input.action, snapshot: item.snapshot, reviewedAt: item.reviewedAt });
        results.push({ grabId: item.grabId, outcome: receipt.outcome });
      } catch (error) {
        const code = status(error);
        // Observe / a denied grant / lost authority stops the whole batch: nothing further is attempted.
        if (code === 503 || code === 403 || code === 0) {
          if (results.length === 0) throw error;
          break;
        }
        results.push({ grabId: item.grabId, outcome: "changed" });
      }
    }
    return { action: input.action, results };
  }
}
