import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { nowIso, type Db } from "@mediarr/database";
import {
  DOMAIN_CATEGORY_DOMAINS,
  DOMAIN_CATEGORY_SOURCES,
  deriveCategory,
  domainCategoryKey,
  domainCategoryProblem,
  parseDomainCategories,
  type DomainCategoryDomain,
} from "@mediarr/download-clients";
import { z } from "zod";

/**
 * ST055: one table of domain × download client. Each cell is the client's own category for that
 * domain (stored per client in app_settings, read by the orchestrator at grab time); an empty cell
 * falls back to the client-wide category, then to Mediarr's default template.
 */
export interface DomainCategoryMatrix {
  domains: { domain: DomainCategoryDomain; defaults: string[] }[];
  clients: {
    id: string;
    name: string;
    enabled: boolean;
    clientCategory: string | null;
    categories: Partial<Record<DomainCategoryDomain, string>>;
  }[];
}

async function readStored(db: Db, clientId: string): Promise<Partial<Record<DomainCategoryDomain, string>>> {
  const row = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", domainCategoryKey(clientId))
    .executeTakeFirst();
  if (!row) return {};
  try {
    return parseDomainCategories(JSON.parse(row.value));
  } catch {
    return {};
  }
}

export async function readDomainCategoryMatrix(db: Db): Promise<DomainCategoryMatrix> {
  const rows = await db
    .selectFrom("download_clients")
    .select(["id", "name", "enabled", "category"])
    .orderBy("priority", "desc")
    .orderBy("name", "asc")
    .execute();
  const clients = [];
  for (const row of rows)
    clients.push({
      id: row.id,
      name: row.name,
      enabled: row.enabled === 1,
      clientCategory: row.category,
      categories: await readStored(db, row.id),
    });
  return {
    domains: DOMAIN_CATEGORY_DOMAINS.map((domain) => ({
      domain,
      defaults: [...new Set(DOMAIN_CATEGORY_SOURCES[domain].map((source) => deriveCategory({ domain: source })))],
    })),
    clients,
  };
}

export const domainCategoryBody = z.strictObject({
  categories: z.partialRecord(z.enum(DOMAIN_CATEGORY_DOMAINS), z.string().max(64).nullable()),
});

/** Replace the cells given (null or empty clears a cell); other cells keep their value. */
export async function saveDomainCategories(
  db: Db,
  clientId: string,
  body: z.infer<typeof domainCategoryBody>,
  authorize: (transaction: Db) => Promise<void>
): Promise<Partial<Record<DomainCategoryDomain, string>>> {
  for (const value of Object.values(body.categories)) {
    if (value === null || value === undefined || value.trim() === "") continue;
    const problem = domainCategoryProblem(value);
    if (problem)
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage(
          problem === "reserved"
            ? "apiMessage.domain_category_reserved"
            : "apiMessage.domain_category_invalid"
        ),
        400
      );
  }
  return db.transaction().execute(async (trx) => {
    await authorize(trx);
    const current = await readStored(trx, clientId);
    const next: Partial<Record<DomainCategoryDomain, string>> = { ...current };
    for (const [domain, value] of Object.entries(body.categories) as [DomainCategoryDomain, string | null | undefined][]) {
      if (value === undefined) continue;
      if (value === null || value.trim() === "") delete next[domain];
      else next[domain] = value;
    }
    const text = JSON.stringify(next);
    const now = nowIso();
    await trx
      .insertInto("app_settings")
      .values({ key: domainCategoryKey(clientId), value: text, updated_at: now })
      .onConflict((conflict) => conflict.column("key").doUpdateSet({ value: text, updated_at: now }))
      .execute();
    return next;
  });
}
