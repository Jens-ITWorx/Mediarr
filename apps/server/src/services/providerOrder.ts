import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { nowIso, type Db } from "@mediarr/database";
import {
  METADATA_REFRESH_CHAINS,
  PROVIDER_ORDER_KEY,
  parseProviderOrders,
  validProviderOrder,
} from "@mediarr/metadata";
import { z } from "zod";

/** ST067: per-domain fallback order of the metadata providers each refresh path already uses. */
export interface ProviderOrderView {
  domains: { domain: string; chain: string[]; order: string[]; custom: boolean }[];
}

async function readStored(db: Db): Promise<Record<string, string[]>> {
  const row = await db.selectFrom("app_settings").select("value").where("key", "=", PROVIDER_ORDER_KEY).executeTakeFirst();
  if (!row) return {};
  try {
    return parseProviderOrders(JSON.parse(row.value));
  } catch {
    return {};
  }
}

export async function readProviderOrder(db: Db): Promise<ProviderOrderView> {
  const stored = await readStored(db);
  return {
    domains: Object.entries(METADATA_REFRESH_CHAINS).map(([domain, chain]) => ({
      domain,
      chain: [...chain],
      order: stored[domain] ?? [...chain],
      custom: stored[domain] !== undefined,
    })),
  };
}

export const providerOrderBody = z.strictObject({
  domain: z.string().min(1).max(32),
  /** null restores the default chain */
  order: z.array(z.string().min(1).max(32)).max(8).nullable(),
});

export async function saveProviderOrder(
  db: Db,
  body: z.infer<typeof providerOrderBody>,
  authorize: (transaction: Db) => Promise<void>
): Promise<ProviderOrderView> {
  if (!METADATA_REFRESH_CHAINS[body.domain] || (body.order !== null && !validProviderOrder(body.domain, body.order)))
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.provider_order_invalid"), 400);
  await db.transaction().execute(async (trx) => {
    await authorize(trx);
    const next = { ...(await readStored(trx)) };
    if (body.order === null) delete next[body.domain];
    else next[body.domain] = body.order;
    const text = JSON.stringify(next);
    const now = nowIso();
    await trx
      .insertInto("app_settings")
      .values({ key: PROVIDER_ORDER_KEY, value: text, updated_at: now })
      .onConflict((conflict) => conflict.column("key").doUpdateSet({ value: text, updated_at: now }))
      .execute();
  });
  return readProviderOrder(db);
}
