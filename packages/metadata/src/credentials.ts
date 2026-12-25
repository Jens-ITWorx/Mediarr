import type { Db } from "@mediarr/database";
import { isPostgresDb, nowIso } from "@mediarr/database";

/**
 * Metadata provider credential store (M24.gov). Keyed providers (TMDB, ComicVine, TheTVDB) are
 * normal Mediarr integrations: an instance owner configures the credential at RUNTIME so the
 * provider can be enabled without rebuilding the container. Resolution order:
 *   1. the credential store (DB) — the owner-configured value;
 *   2. an environment variable of the same name — a fallback for dev / CI / bootstrap / live tests.
 *
 * Secrets are stored as a JSON blob and are NEVER returned in plaintext by any listing/status
 * method — only `resolve()` reveals a value, and only to the adapter making a request. The API
 * layer redacts on read and merges on write (a redacted value posted back keeps the stored
 * secret), matching the rest of Mediarr's integration credential handling.
 */

/** Sentinel a redacted API response uses; a write echoing it keeps the stored secret. */
export const REDACTED_SECRET = "••••••••";

/** Structural SecretBox — encryption at rest (R6). Injected so metadata need not depend on @mediarr/config. */
export interface SecretCipher {
  encrypt(plaintext: string): string;
  decrypt(blob: string): string;
}

export class ProviderCredentialStore {
  constructor(
    private readonly db: Db,
    private readonly env: (key: string) => string | undefined = (k) => process.env[k],
    /** when present, the stored secrets blob is AES-256-GCM encrypted at rest */
    private readonly cipher?: SecretCipher
  ) {}

  #readSecrets(blob: string): Record<string, unknown> {
    return safeParse(this.cipher ? this.cipher.decrypt(blob) : blob);
  }

  /** Reveals a single credential value (DB first, then env fallback). Null when neither has one. */
  async resolve(provider: string, credentialKey: string, connection: Db = this.db): Promise<string | null> {
    let query = connection
      .selectFrom("metadata_provider_credentials")
      .select("secrets")
      .where("provider", "=", provider);
    // A caller already holding an owning transaction must use that connection, including SQLite's
    // single connection. PostgreSQL retains the exact sealed credential witness through commit.
    if (connection.isTransaction && isPostgresDb(connection)) query = query.forShare().noWait();
    const row = await query.executeTakeFirst();
    if (row) {
      const stored = this.#readSecrets(row.secrets)[credentialKey];
      if (typeof stored === "string" && stored.length > 0) return stored;
    }
    const fromEnv = this.env(credentialKey);
    return fromEnv && fromEnv.length > 0 ? fromEnv : null;
  }

  /** True when EVERY required credential key resolves (store or env). [] keys => always true. */
  async isConfigured(provider: string, credentialKeys: string[]): Promise<boolean> {
    if (credentialKeys.length === 0) return true;
    for (const key of credentialKeys) {
      if (!(await this.resolve(provider, key))) return false;
    }
    return true;
  }

  /**
   * Per-key configured status WITHOUT revealing values: for each required key, whether it is set,
   * and from where (store vs env). Safe to surface in the Integration Center.
   */
  async status(
    provider: string,
    credentialKeys: string[]
  ): Promise<{ key: string; configured: boolean; source: "store" | "env" | null }[]> {
    const row = await this.db
      .selectFrom("metadata_provider_credentials")
      .select("secrets")
      .where("provider", "=", provider)
      .executeTakeFirst();
    const stored = row ? this.#readSecrets(row.secrets) : {};
    return credentialKeys.map((key) => {
      const inStore = typeof stored[key] === "string" && (stored[key] as string).length > 0;
      if (inStore) return { key, configured: true, source: "store" as const };
      const inEnv = Boolean(this.env(key));
      return { key, configured: inEnv, source: inEnv ? ("env" as const) : null };
    });
  }

  /**
   * Sets/updates stored credentials for a provider. A value equal to REDACTED_SECRET is treated
   * as "unchanged" and keeps the existing stored value (so a redacted UI round-trip is safe).
   * An empty-string value clears that key.
   */
  async set(provider: string, secrets: Record<string, string>): Promise<void> {
    const existingRow = await this.db
      .selectFrom("metadata_provider_credentials")
      .select("secrets")
      .where("provider", "=", provider)
      .executeTakeFirst();
    const merged: Record<string, string> = {};
    if (existingRow) {
      for (const [k, v] of Object.entries(this.#readSecrets(existingRow.secrets))) {
        if (typeof v === "string") merged[k] = v;
      }
    }
    for (const [key, value] of Object.entries(secrets)) {
      if (value === REDACTED_SECRET) continue; // unchanged
      if (value === "") delete merged[key]; // explicit clear of one key
      else merged[key] = value;
    }
    const now = nowIso();
    const payload = this.cipher ? this.cipher.encrypt(JSON.stringify(merged)) : JSON.stringify(merged);
    if (existingRow) {
      await this.db
        .updateTable("metadata_provider_credentials")
        .set({ secrets: payload, updated_at: now })
        .where("provider", "=", provider)
        .execute();
    } else {
      await this.db
        .insertInto("metadata_provider_credentials")
        .values({ provider, secrets: payload, created_at: now, updated_at: now })
        .execute();
    }
    await this.#closeBreaker(provider);
  }

  /** A circuit opened by the old credential must not delay the first request with the new one. */
  async #closeBreaker(provider: string): Promise<void> {
    await this.db
      .updateTable("metadata_provider_health")
      .set({ breaker_open_until: null, updated_at: nowIso() })
      .where("provider", "=", provider)
      .execute();
  }

  /** Removes all stored credentials for a provider (env fallback, if any, still applies). */
  async clear(provider: string): Promise<void> {
    await this.db.deleteFrom("metadata_provider_credentials").where("provider", "=", provider).execute();
    await this.#closeBreaker(provider);
  }
}

function safeParse(json: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
