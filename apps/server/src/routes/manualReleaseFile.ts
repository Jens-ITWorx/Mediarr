import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import type { Db } from "@mediarr/database";
import { infohashFromTorrentFile, toClientConfig, torrentPayloadName } from "@mediarr/download-clients";
import { EventLog } from "@mediarr/jobs";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import type { Runtime } from "../services/runtime.js";
import { loadClient } from "./downloadClients.js";

/**
 * SN030: a .torrent or .nzb file dropped on the window, sent to a download client the operator
 * chose after reviewing the recognised title. There was no upload path yet, so this is the guarded
 * download-client route for it:
 *  - admin only, and NO deny-all exemption: under Observe/Shadow the central effect guard refuses it;
 *  - the external add needs a broker-minted ACQUISITION capability (refused in Safe/Drain/Paused);
 *  - the file is validated (a parseable torrent with an infohash, or an NZB document) and must
 *    match the client's protocol; the client's own category applies;
 *  - the download carries a `manual-…` correlation tag and is recorded as an event, so it shows up
 *    as an operator-added (adoptable) download rather than a silent library grab.
 */
export const MANUAL_FILE_MAX_BYTES = 2 * 1024 * 1024;

const bodySchema = z
  .object({
    fileName: z.string().min(1).max(255),
    contentBase64: z.string().min(1).max(Math.ceil((MANUAL_FILE_MAX_BYTES * 4) / 3) + 8),
  })
  .strict();

export type ManualFileKind = "torrent" | "nzb";

/** What a dropped file is, from its name and bytes; null when it is neither. */
export function inspectManualFile(
  fileName: string,
  bytes: Uint8Array
): { kind: ManualFileKind; title: string | null; infohash: string | null } | null {
  if (bytes.byteLength === 0 || bytes.byteLength > MANUAL_FILE_MAX_BYTES) return null;
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".torrent")) {
    const infohash = infohashFromTorrentFile(bytes);
    return infohash ? { kind: "torrent", title: torrentPayloadName(bytes), infohash } : null;
  }
  if (lower.endsWith(".nzb")) {
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, 64 * 1024));
    if (!/<nzb[\s>]/i.test(text)) return null;
    const meta = /<meta\s+type=["']title["']\s*>([^<]{1,300})<\/meta>/i.exec(text)?.[1]?.trim() ?? null;
    return { kind: "nzb", title: meta || fileName.replace(/\.nzb$/i, ""), infohash: null };
  }
  return null;
}

const PROTOCOL_FOR: Record<ManualFileKind, string> = { torrent: "torrent", nzb: "usenet" };

export function registerManualReleaseFileRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  app.post(
    "/download-clients/:id/add-file",
    {
      schema: { params: z.object({ id: z.string().min(1).max(200) }), body: bodySchema, tags: ["download-clients"] },
      bodyLimit: Math.ceil((MANUAL_FILE_MAX_BYTES * 4) / 3) + 4096,
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { id } = req.params as { id: string };
      const body = req.body as z.infer<typeof bodySchema>;
      const bytes = new Uint8Array(Buffer.from(body.contentBase64, "base64"));
      const file = inspectManualFile(body.fileName, bytes);
      if (!file) throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.manualFileInvalid"), 400);
      const row = await loadClient(db, id);
      if (row.enabled !== 1 || !runtime.clientRegistry.kinds().includes(row.kind))
        throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.manualFileWrongClient", { apiValue0: `.${file.kind}` }), 409);
      const adapter = runtime.clientRegistry.get(row.kind);
      if (adapter.capabilities.protocol !== PROTOCOL_FOR[file.kind])
        throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.manualFileWrongClient", { apiValue0: `.${file.kind}` }), 409);
      const grant = await runtime.effectBroker.authorize("ACQUISITION", "downloads.manual-file");
      if (!grant.granted)
        throw new AppError(ErrorCode.EFFECT_DENIED, applicationMessage("apiMessage.download_client_changes_are_disabled_eb8d778d95"), 503);
      const config = toClientConfig(row, runtime.secretBox);
      const correlationId = `manual-${randomUUID()}`;
      const title = (file.title ?? body.fileName).slice(0, 300);
      const added = await adapter.add(grant.capability, config, {
        fileContent: bytes,
        fileName: body.fileName.replace(/[^\w.\- ]+/g, "_").slice(0, 200),
        releaseTitle: title,
        ...(config.category ? { category: config.category } : {}),
        correlationId,
      });
      await new EventLog(db).append("download.manual_file_added", {
        correlationId,
        payload: { clientId: id, kind: file.kind, title, infohash: file.infohash, externalId: added.externalId, actorUserId: actor.id },
      });
      return { ok: true as const, title, kind: file.kind, externalId: added.externalId, correlationId };
    }
  );
}
