import type { Db, DownloadClientsTable } from "@mediarr/database";
import { configuredClientCapabilities, type ClientConfig, type ClientProtocol, type DownloadClientAdapter } from "./types.js";

/**
 * Structural view of the encryption-at-rest box (R6). Download-client passwords / API keys and any
 * secret-keyed settings are stored encrypted; the router decrypts them only when handing a config to
 * an adapter. Decryption is a no-op on legacy plaintext, so pre-encryption rows keep working.
 */
export interface SecretCipher {
  decrypt(value: string): string;
  decryptFields(obj: Record<string, unknown>): Record<string, unknown>;
}

export class AdapterRegistry {
  readonly #adapters = new Map<string, DownloadClientAdapter>();

  register(adapter: DownloadClientAdapter): void {
    if (this.#adapters.has(adapter.kind)) throw new Error(`Adapter "${adapter.kind}" already registered`);
    this.#adapters.set(adapter.kind, adapter);
  }

  get(kind: string): DownloadClientAdapter {
    const adapter = this.#adapters.get(kind);
    if (!adapter) throw new Error(`No adapter registered for kind "${kind}"`);
    return adapter;
  }

  kinds(): string[] {
    return [...this.#adapters.keys()];
  }
}

export function toClientConfig(row: DownloadClientsTable, cipher?: SecretCipher): ClientConfig {
  const settings = JSON.parse(row.settings) as Record<string, unknown>;
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    host: row.host,
    port: row.port,
    useSsl: row.use_ssl === 1,
    urlBase: row.url_base,
    username: row.username,
    password: cipher && row.password ? cipher.decrypt(row.password) : row.password,
    apiKey: cipher && row.api_key ? cipher.decrypt(row.api_key) : row.api_key,
    category: row.category,
    settings: cipher ? cipher.decryptFields(settings) : settings,
  };
}

/**
 * Routes a grab to a client: enabled clients whose adapter speaks the release protocol, highest
 * priority first (ties broken by name for determinism). No hidden fallback chains — if the
 * chosen client rejects the add, the failure is explicit and reason-specific.
 */
export class ClientRouter {
  constructor(
    private readonly db: Db,
    private readonly registry: AdapterRegistry,
    private readonly cipher?: SecretCipher
  ) {}

  async route(protocol: ClientProtocol): Promise<{ adapter: DownloadClientAdapter; config: ClientConfig } | null> {
    const rows = await this.db
      .selectFrom("download_clients")
      .selectAll()
      .where("enabled", "=", 1)
      .orderBy("priority", "desc")
      .orderBy("name", "asc")
      .execute();
    for (const row of rows) {
      let adapter: DownloadClientAdapter;
      try {
        adapter = this.registry.get(row.kind);
      } catch {
        continue; // configured kind without a registered adapter — skip, do not crash routing
      }
      const config = toClientConfig(row, this.cipher);
      if (configuredClientCapabilities(adapter, config).protocol === protocol) {
        return { adapter, config };
      }
    }
    return null;
  }

  /** The protocol of one configured client (enabled or not); null when it cannot be resolved. */
  async protocolOf(clientId: string): Promise<ClientProtocol | null> {
    const row = await this.db
      .selectFrom("download_clients")
      .selectAll()
      .where("id", "=", clientId)
      .executeTakeFirst();
    if (!row) return null;
    try {
      return configuredClientCapabilities(this.registry.get(row.kind), toClientConfig(row, this.cipher))
        .protocol;
    } catch {
      return null;
    }
  }

  async listConfigured(): Promise<{ adapter: DownloadClientAdapter; config: ClientConfig }[]> {
    const rows = await this.db
      .selectFrom("download_clients")
      .selectAll()
      .where("enabled", "=", 1)
      .execute();
    const result: { adapter: DownloadClientAdapter; config: ClientConfig }[] = [];
    for (const row of rows) {
      try {
        result.push({ adapter: this.registry.get(row.kind), config: toClientConfig(row, this.cipher) });
      } catch {
        // unregistered kind — surfaced via health elsewhere
      }
    }
    return result;
  }
}
