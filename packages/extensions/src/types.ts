/**
 * M33 extension boundary.
 *
 * This is deliberately a contract registry, not a general-purpose plugin loader.  Mediarr runs
 * adapters that ship with the application and are statically reviewed.  A manifest may describe
 * a future externally distributed integration, but it can never cause arbitrary code to be
 * loaded or executed by this package.  That is the security boundary promised by TARGET_ARCHITECTURE.
 */

export const EXTENSION_API_VERSION = 1 as const;

export const EXTENSION_KINDS = [
  "metadata-provider",
  "acquisition-source",
  "indexed-release-source",
  "peer-search-source",
  "download-executor",
  "indexer-definition-source",
  "subtitle-provider",
  "media-server-publisher",
  "notification-provider",
  "list-provider",
  "monitor-provider",
  "extractor-provider",
  "post-processor",
] as const;

export type ExtensionKind = (typeof EXTENSION_KINDS)[number];

export const EXTENSION_PERMISSIONS = [
  "network",
  "secrets",
  "filesystem-read",
  "filesystem-write",
  "process",
] as const;
export type ExtensionPermission = (typeof EXTENSION_PERMISSIONS)[number];

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

/** A bounded structural config schema; remote refs and executable validation are intentionally absent. */
export interface ConfigSchema {
  type: "object" | "string" | "number" | "integer" | "boolean" | "array";
  description?: string;
  enum?: readonly JsonPrimitive[];
  properties?: Readonly<Record<string, ConfigSchema>>;
  required?: readonly string[];
  additionalProperties?: boolean;
  items?: ConfigSchema;
}

export interface ExtensionManifest {
  id: string;
  displayName: string;
  version: string;
  apiVersion: typeof EXTENSION_API_VERSION;
  kinds: readonly ExtensionKind[];
  capabilities: readonly string[];
  configSchema: ConfigSchema;
  /** Names only. Values are resolved by the host at call time and never appear in status/config. */
  secretKeys?: readonly string[];
  permissions: readonly ExtensionPermission[];
  homepage?: string;
  /**
   * Mediarr versions this extension works with (TODO 264), as space-separated comparators, e.g.
   * ">=0.2.0 <1.0.0". Absent: any version speaking the same extension API.
   */
  mediarrVersions?: string;
}

export interface ExtensionHealth {
  state: "healthy" | "degraded" | "unavailable";
  detail?: string;
}

/** A statically linked adapter. There is intentionally no path, URL, module specifier, or eval hook. */
export interface BuiltinExtension {
  manifest: ExtensionManifest;
  health?: (signal: AbortSignal) => Promise<ExtensionHealth>;
}

export interface ExtensionStatus {
  id: string;
  state: ExtensionHealth["state"];
  detail: string | null;
  checkedAt: string | null;
  failures: number;
}

export type ManifestValidation = { ok: true } | { ok: false; errors: string[] };
export type ConfigValidation = { ok: true } | { ok: false; errors: string[] };
