import { randomUUID } from "node:crypto";
import type { SecretBox } from "@mediarr/config";
import { nowIso, sql, type Db, type SubtitleTranslationProvidersTable } from "@mediarr/database";
import { sanitizeForEgress, type SafeHttpClient } from "@mediarr/networking";
import {
  LibreTranslateAdapter,
  translateSubtitleDocument,
  type SubtitleTranslationProvider,
  type TranslationProbe,
} from "@mediarr/subtitles";
import { mergeSettings, openSettings, redactSettings, sealSettings } from "./secret-fields.js";

const TRANSLATION_PROVIDER_KIND = "libretranslate";
const MAX_PROVIDER_NAME_LENGTH = 80;
const MAX_PROVIDER_URL_LENGTH = 2_048;
const MAX_PROVIDER_API_KEY_LENGTH = 1_024;
const MAX_HEALTH_ERROR_LENGTH = 500;

export interface TranslationProviderHealth {
  ok: boolean;
  checkedAt: string;
  detail: string;
  languages?: number;
  sourceLanguage?: string;
  targetLanguage?: string;
}

export interface SubtitleTranslationProviderSummary {
  id: string;
  name: string;
  kind: typeof TRANSLATION_PROVIDER_KIND;
  configRevision: string;
  enabled: boolean;
  priority: number;
  settings: Record<string, unknown>;
  credentialPresent: boolean;
  health: TranslationProviderHealth | null;
  lastHealthAt: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateSubtitleTranslationProviderInput {
  name: string;
  baseUrl: string;
  apiKey?: string | undefined;
  enabled: boolean;
  priority: number;
}

export interface UpdateSubtitleTranslationProviderInput {
  name?: string | undefined;
  baseUrl?: string | undefined;
  apiKey?: string | undefined;
  enabled?: boolean | undefined;
  priority?: number | undefined;
}

interface TranslationSettings extends Record<string, unknown> {
  baseUrl: string;
  apiKey?: string;
}

function safeErrorMessage(error: unknown): string {
  const raw =
    error instanceof Error && error.message ? error.message : "Translation provider failed";
  return String(sanitizeForEgress(raw).value).slice(0, MAX_HEALTH_ERROR_LENGTH);
}

function providerName(value: unknown): string {
  if (typeof value !== "string")
    throw new Error("Translation provider name is required and must be shorter than 80 characters");
  const name = value.trim();
  if (!name || name.length > MAX_PROVIDER_NAME_LENGTH)
    throw new Error("Translation provider name is required and must be shorter than 80 characters");
  return name;
}

function providerPriority(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 1_000)
    throw new Error("Translation provider priority must be a whole number between 0 and 1000");
  return value;
}

function providerEnabled(value: unknown): boolean {
  if (typeof value !== "boolean")
    throw new Error("Translation provider enabled state must be boolean");
  return value;
}

function normalizedUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_PROVIDER_URL_LENGTH)
    throw new Error(
      "Translation provider URL is required and must be shorter than 2048 characters"
    );
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("Translation provider URL is invalid");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new Error("Translation provider URL must use HTTP or HTTPS");
  if (url.username || url.password)
    throw new Error("Translation provider URL must not include credentials");
  if (url.search || url.hash)
    throw new Error("Translation provider URL must not include a query string or fragment");
  url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  return url.toString();
}

function translationSettings(value: Record<string, unknown>): TranslationSettings {
  const baseUrl = normalizedUrl(value.baseUrl);
  const apiKey = value.apiKey;
  if (
    apiKey !== undefined &&
    (typeof apiKey !== "string" || apiKey.length > MAX_PROVIDER_API_KEY_LENGTH)
  )
    throw new Error("Translation provider API key must be a string shorter than 1024 characters");
  return {
    baseUrl,
    ...(typeof apiKey === "string" && apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
  };
}

function settingsFromRow(
  row: SubtitleTranslationProvidersTable,
  cipher?: SecretBox
): TranslationSettings {
  let settings: Record<string, unknown>;
  try {
    settings = openSettings(row.settings, cipher);
  } catch {
    throw new Error(`Translation provider "${row.name}" has unreadable settings`);
  }
  return translationSettings(settings);
}

function healthFromRow(value: string | null): TranslationProviderHealth | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    if (
      typeof parsed.ok !== "boolean" ||
      typeof parsed.checkedAt !== "string" ||
      typeof parsed.detail !== "string"
    )
      return null;
    return {
      ok: parsed.ok,
      checkedAt: parsed.checkedAt,
      detail: String(sanitizeForEgress(parsed.detail).value).slice(0, MAX_HEALTH_ERROR_LENGTH),
      ...(typeof parsed.languages === "number" ? { languages: parsed.languages } : {}),
      ...(typeof parsed.sourceLanguage === "string"
        ? { sourceLanguage: parsed.sourceLanguage }
        : {}),
      ...(typeof parsed.targetLanguage === "string"
        ? { targetLanguage: parsed.targetLanguage }
        : {}),
    };
  } catch {
    return null;
  }
}

function summary(
  row: SubtitleTranslationProvidersTable,
  cipher?: SecretBox
): SubtitleTranslationProviderSummary {
  let settings: TranslationSettings | Record<string, unknown> = {};
  try {
    settings = settingsFromRow(row, cipher);
  } catch {
    // A malformed legacy row should be visible as unhealthy rather than crashing the whole Studio.
    settings = {};
  }
  return {
    id: row.id,
    name: row.name,
    kind: TRANSLATION_PROVIDER_KIND,
    configRevision: row.config_revision,
    enabled: Number(row.enabled) === 1,
    priority: Number(row.priority),
    settings: sanitizeForEgress(redactSettings(settings)).value,
    credentialPresent: typeof settings.apiKey === "string" && settings.apiKey.length > 0,
    health: healthFromRow(row.last_health),
    lastHealthAt: row.last_health_at,
    lastSuccessAt: row.last_success_at,
    lastFailureAt: row.last_failure_at,
    lastError: row.last_error ? safeErrorMessage(new Error(row.last_error)) : null,
    consecutiveFailures: Number(row.consecutive_failures),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Runtime-owned translation configuration and health state. It intentionally supports one verified
 * protocol first (LibreTranslate), while leaving a clean provider boundary for future adapters.
 */
export class SubtitleTranslationService {
  constructor(
    private readonly db: Db,
    private readonly http: SafeHttpClient,
    private readonly cipher?: SecretBox
  ) {}

  async list(): Promise<SubtitleTranslationProviderSummary[]> {
    const rows = await this.db
      .selectFrom("subtitle_translation_providers")
      .selectAll()
      .orderBy("priority")
      .orderBy("name")
      .execute();
    return rows.map((row) => summary(row, this.cipher));
  }

  async find(id: string): Promise<SubtitleTranslationProviderSummary | null> {
    const row = await this.db
      .selectFrom("subtitle_translation_providers")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    return row ? summary(row, this.cipher) : null;
  }

  async create(input: CreateSubtitleTranslationProviderInput): Promise<string> {
    const name = providerName(input.name);
    const settings = translationSettings({ baseUrl: input.baseUrl, apiKey: input.apiKey });
    const enabled = providerEnabled(input.enabled);
    const priority = providerPriority(input.priority);
    const now = nowIso();
    const id = randomUUID();
    await this.db
      .insertInto("subtitle_translation_providers")
      .values({
        id,
        name,
        kind: TRANSLATION_PROVIDER_KIND,
        config_revision: randomUUID(),
        settings: sealSettings(settings, this.cipher),
        enabled: enabled ? 1 : 0,
        priority,
        last_health: null,
        last_health_at: null,
        last_success_at: null,
        last_failure_at: null,
        last_error: null,
        consecutive_failures: 0,
        created_at: now,
        updated_at: now,
      })
      .execute();
    return id;
  }

  async update(id: string, input: UpdateSubtitleTranslationProviderInput): Promise<void> {
    const row = await this.#load(id);
    const existing = settingsFromRow(row, this.cipher);
    const incoming: Record<string, unknown> = {
      ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
      ...(input.apiKey !== undefined ? { apiKey: input.apiKey } : {}),
    };
    // mergeSettings returns the posted settings only, so retain all non-posted fields (notably the
    // endpoint) before applying redaction-aware secret replacement. A toggle must never erase an
    // otherwise valid provider configuration.
    const settings = translationSettings({ ...existing, ...mergeSettings(existing, incoming) });
    const name = input.name === undefined ? row.name : providerName(input.name);
    const enabled = input.enabled === undefined ? undefined : providerEnabled(input.enabled);
    const priority = input.priority === undefined ? undefined : providerPriority(input.priority);
    await this.db
      .updateTable("subtitle_translation_providers")
      .set({
        name,
        config_revision: randomUUID(),
        settings: sealSettings(settings, this.cipher),
        ...(enabled === undefined ? {} : { enabled: enabled ? 1 : 0 }),
        ...(priority === undefined ? {} : { priority }),
        updated_at: nowIso(),
      })
      .where("id", "=", id)
      .execute();
  }

  async remove(id: string): Promise<void> {
    await this.#load(id);
    await this.db.deleteFrom("subtitle_translation_providers").where("id", "=", id).execute();
  }

  async test(id: string, signal?: AbortSignal): Promise<TranslationProviderHealth> {
    const { provider } = await this.#enabledProvider(id);
    try {
      const probe = await provider.probe(signal);
      const health = this.#healthyProbe(probe);
      await this.#recordHealth(id, health, true);
      return health;
    } catch (error) {
      const message = safeErrorMessage(error);
      await this.#recordHealth(
        id,
        {
          ok: false,
          checkedAt: nowIso(),
          detail: message,
        },
        false
      );
      throw new Error(`Translation connection test failed: ${message}`);
    }
  }

  async translateDocument(
    id: string,
    text: string,
    sourceLanguage: string,
    targetLanguage: string,
    format: string | null | undefined,
    signal?: AbortSignal,
    expectedConfigRevision?: string
  ): Promise<string> {
    const { provider } = await this.#enabledProvider(id, expectedConfigRevision);
    let providerAttempted = false;
    const trackedProvider: SubtitleTranslationProvider = {
      key: provider.key,
      languages: (requestSignal) => provider.languages(requestSignal),
      translateSegments: async (segments, from, to, requestSignal) => {
        providerAttempted = true;
        return provider.translateSegments(segments, from, to, requestSignal);
      },
      probe: (requestSignal) => provider.probe(requestSignal),
    };
    let translated: string;
    try {
      translated = await translateSubtitleDocument(
        text,
        sourceLanguage,
        targetLanguage,
        format,
        trackedProvider,
        signal
      );
    } catch (error) {
      if (providerAttempted) await this.recordTranslationFailure(id, error).catch(() => undefined);
      throw error;
    }
    if (providerAttempted) await this.recordTranslationSuccess(id, sourceLanguage, targetLanguage);
    return translated;
  }

  async recordTranslationSuccess(
    id: string,
    sourceLanguage: string,
    targetLanguage: string
  ): Promise<void> {
    await this.#recordHealth(
      id,
      {
        ok: true,
        checkedAt: nowIso(),
        detail: "Subtitle translation completed successfully.",
        sourceLanguage,
        targetLanguage,
      },
      true
    );
  }

  async recordTranslationFailure(id: string, error: unknown): Promise<void> {
    await this.#recordHealth(
      id,
      { ok: false, checkedAt: nowIso(), detail: safeErrorMessage(error) },
      false
    );
  }

  async #load(id: string): Promise<SubtitleTranslationProvidersTable> {
    const row = await this.db
      .selectFrom("subtitle_translation_providers")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row) throw new Error("Translation provider not found");
    if (row.kind !== TRANSLATION_PROVIDER_KIND)
      throw new Error(`Translation provider "${row.name}" uses an unsupported adapter`);
    return row;
  }

  async #enabledProvider(
    id: string,
    expectedConfigRevision?: string
  ): Promise<{
    row: SubtitleTranslationProvidersTable;
    provider: SubtitleTranslationProvider;
  }> {
    const row = await this.#load(id);
    if (expectedConfigRevision !== undefined && row.config_revision !== expectedConfigRevision)
      throw new Error(
        "Translation provider configuration changed after this job was queued; requeue it"
      );
    if (Number(row.enabled) !== 1)
      throw new Error(`Translation provider "${row.name}" is disabled; enable it before use`);
    const settings = settingsFromRow(row, this.cipher);
    return { row, provider: new LibreTranslateAdapter(this.http, settings) };
  }

  #healthyProbe(probe: TranslationProbe): TranslationProviderHealth {
    return {
      ok: true,
      checkedAt: nowIso(),
      detail: `Connected and translated a minimal probe from ${probe.sourceLanguage} to ${probe.targetLanguage}.`,
      languages: probe.languages.length,
      sourceLanguage: probe.sourceLanguage,
      targetLanguage: probe.targetLanguage,
    };
  }

  async #recordHealth(
    id: string,
    health: TranslationProviderHealth,
    success: boolean
  ): Promise<void> {
    const now = nowIso();
    await this.db
      .updateTable("subtitle_translation_providers")
      .set({
        last_health: JSON.stringify(health),
        last_health_at: now,
        ...(success
          ? {
              last_success_at: now,
              last_error: null,
              consecutive_failures: 0,
            }
          : {
              last_failure_at: now,
              last_error: health.detail,
              // Keep this in the SQL update so simultaneous durable retries cannot lose failures.
              consecutive_failures: sql<number>`coalesce(consecutive_failures, 0) + 1`,
            }),
        updated_at: now,
      })
      .where("id", "=", id)
      .execute();
  }
}
