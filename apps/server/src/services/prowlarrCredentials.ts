import { createHmac, randomBytes } from "node:crypto";
import type { SecretBox } from "@mediarr/config";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import { IndexerRequestError, TorznabClient } from "@mediarr/indexers";
import { EventLog } from "@mediarr/jobs";
import { z } from "zod";
import type { HttpRequester } from "@mediarr/networking";
import { PROWLARR_CREDENTIALS_APPLY } from "../effects/observeConfigImport.js";
import { beginConfigRestorePoint } from "./configRestorePoints.js";
import { openColumn, sealColumn } from "./secret-fields.js";

type Connection = { url: string; apiKey: string };
const revisionKey = randomBytes(32);
const donorInventory = z.array(z.object({ id: z.number().int().positive(), protocol: z.string() })).max(500);

function conflict(message: string): never {
  throw new AppError(ErrorCode.CONFLICT, message, 409);
}

function reviewedSource(value: string): URL {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new AppError(ErrorCode.VALIDATION_FAILED, "Enter a Prowlarr HTTP address without credentials or a query.", 400);
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url;
}

function endpointId(source: URL, address: string): number | null {
  try {
    const url = new URL(address);
    if (url.origin !== source.origin || url.search || url.hash || url.username || url.password) return null;
    const prefix = source.pathname.replace(/\/+$/, "") + "/";
    if (!url.pathname.startsWith(prefix)) return null;
    const suffix = /^([1-9]\d*)\/api\/?$/.exec(url.pathname.slice(prefix.length));
    const id = Number(suffix?.[1]);
    return Number.isSafeInteger(id) ? id : null;
  } catch {
    return null;
  }
}

async function currentRows(db: Db, source: URL, apiKey: string, cipher: SecretBox) {
  const enabled = await db.selectFrom("indexers").select(["id", "url", "protocol", "api_key", "updated_at"])
    .where("enabled", "=", 1).orderBy("id").execute();
  const rows = enabled.flatMap((row) => {
    const donorId = endpointId(source, row.url);
    return donorId === null ? [] : [{ ...row, donorId, changed: openColumn(row.api_key, cipher) !== apiKey }];
  });
  if (!rows.length || rows.length > 100 || new Set(rows.map((row) => row.donorId)).size !== rows.length)
    conflict("Review requires a nonempty, unambiguous set of existing Prowlarr feeds.");
  return rows;
}

function checkDonor(rows: Awaited<ReturnType<typeof currentRows>>, donor: z.infer<typeof donorInventory>) {
  for (const row of rows) {
    const matching = donor.filter((indexer) => indexer.id === row.donorId);
    const protocol = matching[0]?.protocol === "torrent" ? "torznab"
      : matching[0]?.protocol === "usenet" ? "newznab" : null;
    if (matching.length !== 1 || !protocol || row.protocol !== protocol)
      conflict("A reviewed feed no longer matches the Prowlarr endpoint and protocol.");
  }
}

export async function assertProwlarrRepairObserve(db: Db) {
  const setting = await db.selectFrom("app_settings").select("value").where("key", "=", "runtime.denyAllSideEffects").executeTakeFirst();
  if (setting?.value !== "1")
    throw new AppError(ErrorCode.EFFECT_DENIED, "Prowlarr credential repair requires Observe.", 503);
}

export function prowlarrCredentialRepair(db: Db, http: HttpRequester, cipher: SecretBox) {
  function revision(source: URL, apiKey: string, actor: string, rows: Awaited<ReturnType<typeof currentRows>>) {
    return createHmac("sha256", revisionKey).update(JSON.stringify([source.href, apiKey, actor, rows])).digest("hex");
  }

  async function verify(connection: Connection) {
    const source = reviewedSource(connection.url);
    return { source, rows: await currentRows(db, source, connection.apiKey, cipher) };
  }

  async function verifySource(source: URL, apiKey: string) {
    try {
      const response = await http.request(source.href.replace(/\/+$/, "") + "/api/v1/indexer", {
        headers: { "x-api-key": apiKey, accept: "application/json" },
      });
      return donorInventory.parse(response.json());
    } catch {
      throw new AppError(ErrorCode.VALIDATION_FAILED, "The supplied key could not authenticate to Prowlarr.", 400);
    }
  }

  return {
    async preview(connection: Connection, actor: string) {
      await assertProwlarrRepairObserve(db);
      const { source, rows } = await verify(connection);
      checkDonor(rows, await verifySource(source, connection.apiKey));
      return { revision: revision(source, connection.apiKey, actor, rows), matched: rows.length, changed: rows.filter((row) => row.changed).length };
    },

    async apply(connection: Connection, actor: string, expectedRevision: string, authorize: (trx: Db) => Promise<void>) {
      await assertProwlarrRepairObserve(db);
      const { source, rows } = await verify(connection);
      if (revision(source, connection.apiKey, actor, rows) !== expectedRevision)
        conflict("The key, review scope or feed inventory changed. Preview again.");
      checkDonor(rows, await verifySource(source, connection.apiKey));
      const capsVerifiedProtocols: string[] = [];
      const rateLimitedProtocols: string[] = [];
      for (const protocol of ["torznab", "newznab"] as const) {
        const samples = rows.filter((row) => row.protocol === protocol).sort((a, b) => a.donorId - b.donorId).slice(0, 2);
        if (!samples.length) continue;
        for (const sample of samples) {
          try {
            await new TorznabClient(http, {
              indexerId: sample.id, indexerName: "Reviewed Prowlarr feed", url: sample.url,
              protocol, apiKey: connection.apiKey,
            }).fetchCapabilities();
            capsVerifiedProtocols.push(protocol);
            break;
          } catch (error) {
            if (!(error instanceof IndexerRequestError && error.detail.statusCode === 429))
              conflict("The supplied key did not pass a representative feed's capability check.");
          }
        }
        if (!capsVerifiedProtocols.includes(protocol))
          rateLimitedProtocols.push(protocol);
      }
      if (!capsVerifiedProtocols.length)
        conflict("Prowlarr rate-limited every representative capability check. Preview again later.");

      return db.transaction().execute(async (trx) => {
        await authorize(trx);
        await assertProwlarrRepairObserve(trx);
        const changed = rows.filter((row) => row.changed);
        const finishRestore = changed.length ? await beginConfigRestorePoint(trx, {
          operation: PROWLARR_CREDENTIALS_APPLY,
          selection: [{ table: "indexers", ids: changed.map((row) => row.id) }],
          cipher,
        }) : null;
        const current = await currentRows(trx, source, connection.apiKey, cipher);
        if (revision(source, connection.apiKey, actor, current) !== expectedRevision)
          conflict("The reviewed feed inventory changed during validation. Preview again.");
        for (const row of changed) {
          const updated = await trx.updateTable("indexers")
            .set({ api_key: sealColumn(connection.apiKey, cipher), updated_at: nowIso() })
            .where("id", "=", row.id).where("enabled", "=", 1).where("url", "=", row.url)
            .where("protocol", "=", row.protocol).where("updated_at", "=", row.updated_at)
            .where("api_key", row.api_key === null ? "is" : "=", row.api_key).executeTakeFirst();
          if (updated.numUpdatedRows !== 1n) conflict("A reviewed feed changed during Apply. Preview again.");
        }
        const restorePointId = finishRestore ? await finishRestore() : null;
        if (changed.length && !restorePointId) throw new Error("Prowlarr credential restore point was not recorded");
        if (restorePointId) await new EventLog(trx).append(PROWLARR_CREDENTIALS_APPLY, {
          payload: { changed: changed.length, verified: rows.length, capsVerifiedProtocols, rateLimitedProtocols, restorePointId },
        });
        return { changed: changed.length, verified: rows.length, capsVerifiedProtocols, rateLimitedProtocols, restorePointId, touched: changed.map((row) => row.id) };
      });
    },
  };
}
