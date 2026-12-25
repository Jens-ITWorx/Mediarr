import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import { z } from "zod";
import { Secret } from "./secret.js";

export { Secret, secret } from "./secret.js";
export { SecretBox } from "./secretbox.js";

const envSchema = z.object({
  MEDIARR_ENV: z.enum(["development", "production", "test"]).default("production"),
  MEDIARR_HOST: z.string().default("0.0.0.0"),
  MEDIARR_PORT: z.coerce.number().int().min(1).max(65535).default(9494),
  MEDIARR_DATA_DIR: z.string().default("./data"),
  MEDIARR_MOVIE_ROOT: z.string().min(1).optional(),
  MEDIARR_SERIES_ROOT: z.string().min(1).optional(),
  MEDIARR_MUSIC_ROOT: z.string().min(1).optional(),
  MEDIARR_BOOK_ROOT: z.string().min(1).optional(),
  MEDIARR_AUDIOBOOK_ROOT: z.string().min(1).optional(),
  MEDIARR_COMIC_ROOT: z.string().min(1).optional(),
  MEDIARR_PODCAST_ROOT: z.string().min(1).optional(),
  MEDIARR_PERIODICAL_ROOT: z.string().min(1).optional(),
  MEDIARR_CREATOR_ROOT: z.string().min(1).optional(),
  MEDIARR_GAME_ROOT: z.string().min(1).optional(),
  /** optional adult domain library root (TODO 258); without it adult imports fail closed */
  MEDIARR_ADULT_ROOT: z.string().min(1).optional(),
  MEDIARR_MEDIA_ROOTS_READ_ONLY: z.enum(["0", "1"]).default("0"),
  MEDIARR_CAPTAIN_PILOT_WRITES: z.enum(["0", "1"]).default("0"),
  /** Owner opt-in directory of isolated post-processor plugins (*.mjs); unset = none load. */
  MEDIARR_PLUGIN_DIR: z.string().min(1).optional(),
  /** Explicit container-local source directories; empty means no extra Workbench browsing scope. */
  MEDIARR_DOWNLOAD_ROOTS_JSON: z.string().default("[]"),
  MEDIARR_ORPHAN_RECYCLE_DOWNLOAD_ROOTS_JSON: z.string().default("[]"),
  MEDIARR_LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),
  MEDIARR_DB_DRIVER: z.enum(["sqlite", "postgres"]).default("sqlite"),
  /** "auto": an image that meets a newer schema restores the recorded pre-migration snapshot. */
  MEDIARR_ROLLBACK_RESTORE: z.enum(["auto", "off"]).default("off"),
  MEDIARR_DB_SQLITE_PATH: z.string().optional(),
  MEDIARR_DB_POSTGRES_URL: z.string().optional(),
  /** Comma-separated hostnames/CIDRs exempted from outbound private-network blocking.
   * Required for legitimate LAN integrations (qBittorrent, Plex, ...) — explicit, never implicit. */
  MEDIARR_ALLOW_PRIVATE_HOSTS: z.string().default(""),
  /** Cookie/session signing key. Auto-generated and persisted under the data dir when absent. */
  MEDIARR_SECRET_KEY: z.string().min(32).optional(),
  /** Previous signing key during rotation: cookies signed with it stay valid until re-issued. */
  MEDIARR_SECRET_KEY_PREVIOUS: z.string().min(32).optional(),
  MEDIARR_BOOTSTRAP_TOKEN: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().min(32).refine(
      (token) => token.trim().length >= 32 && token.trim() !== "replace-with-a-new-random-value-of-at-least-32-characters",
      "Choose a new random bootstrap token of at least 32 characters"
    ).optional()
  ),
  /** "1" when served over HTTPS (directly or via a TLS-terminating proxy): cookies get Secure. */
  MEDIARR_SECURE_COOKIES: z.enum(["0", "1"]).default("0"),
  /** Explicit acknowledgement for supported plain-HTTP LAN/loopback deployments. */
  MEDIARR_ALLOW_INSECURE_HTTP: z.enum(["0", "1"]).default("0"),
  /** Absolute path to the built web app (container layout); defaults to the workspace-relative path. */
  MEDIARR_WEB_DIST: z.string().optional(),
  /**
   * Trusted reverse proxies for X-Forwarded-For (R6.4). Default "" → NOT trusted (direct access): the
   * socket IP is authoritative, so a client cannot spoof its IP for login rate-limiting / audit. Set a
   * comma-separated CIDR/IP allow-list (e.g. "127.0.0.1,10.0.0.0/8") for a known reverse proxy.
   */
  MEDIARR_TRUSTED_PROXIES: z.string().default(""),
  /** Canonical browser origin for WebAuthn/OIDC behind a reverse proxy. */
  MEDIARR_PUBLIC_URL: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.string().url().optional()
  ),
  /**
   * SN066 (owner decision 2026-11-11): an optional read-only Docker socket proxy (containers list only)
   * used to suggest existing *arr apps on the same host. Never the Docker socket itself.
   */
  MEDIARR_DOCKER_DISCOVERY_URL: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.string().url().optional()
  ),
  /** Optional OpenID Connect provider. Issuer + client id enable OIDC; neither is enabled by default. */
  MEDIARR_OIDC_ISSUER_URL: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.string().url().optional()
  ),
  MEDIARR_OIDC_CLIENT_ID: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.string().min(1).optional()
  ),
  MEDIARR_OIDC_CLIENT_SECRET: z.preprocess(
    (value) => (typeof value === "string" && value === "" ? undefined : value),
    z.string().min(1).optional()
  ),
  MEDIARR_OIDC_DISPLAY_NAME: z.string().default("Single sign-on"),
  MEDIARR_OIDC_SCOPES: z.string().default("openid profile email"),
  /** Explicit external-assurance mapping. Empty means OIDC NEVER substitutes for local MFA. */
  MEDIARR_OIDC_TRUSTED_AMR: z.string().default(""),
  MEDIARR_OIDC_TRUSTED_ACR: z.string().default(""),
  /** Optional defense-in-depth signature for Release Push webhook ingress. */
  MEDIARR_RELEASE_PUSH_HMAC_MODE: z.enum(["off", "required"]).default("off"),
  MEDIARR_RELEASE_PUSH_HMAC_SECRET: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.string().min(32).optional()
  ),
  /** Maximum absolute clock skew for signed Release Push timestamps. */
  MEDIARR_RELEASE_PUSH_HMAC_MAX_SKEW_SECONDS: z.coerce.number().int().min(30).max(900).default(300),
  /**
   * Optional encrypted offsite backup to an S3-compatible bucket. Credentials and the encryption
   * passphrase may be deployment-managed; interface-managed targets are sealed with the external master key.
   */
  MEDIARR_OFFSITE_S3_ENDPOINT: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.string().url().optional()
  ),
  MEDIARR_OFFSITE_S3_BUCKET: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z
      .string()
      .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, "must be a valid S3 bucket name")
      .optional()
  ),
  MEDIARR_OFFSITE_S3_REGION: z
    .string()
    .regex(/^[a-z0-9-]{1,32}$/, "must be a region such as us-east-1")
    .default("us-east-1"),
  MEDIARR_OFFSITE_S3_PREFIX: z
    .string()
    .regex(
      /^(?:(?!\.\.?\/)[A-Za-z0-9._-]+\/){0,8}$/,
      "must be empty or slash-terminated path segments"
    )
    .default("mediarr/"),
  MEDIARR_OFFSITE_S3_ADDRESSING: z.enum(["path", "virtual"]).default("path"),
  MEDIARR_OFFSITE_S3_ACCESS_KEY_ID: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z
      .string()
      .min(1)
      .max(128)
      .regex(/^[\x21-\x7e]+$/)
      .optional()
  ),
  MEDIARR_OFFSITE_S3_SECRET_ACCESS_KEY: z.preprocess(
    (value) => (typeof value === "string" && value === "" ? undefined : value),
    z.string().min(1).max(256).optional()
  ),
  MEDIARR_OFFSITE_PASSPHRASE: z.preprocess(
    (value) => (typeof value === "string" && value === "" ? undefined : value),
    z.string().min(16, "must be at least 16 characters").max(1024).optional()
  ),
  /** Explicit acknowledgement for a plain-HTTP S3-compatible endpoint (for example LAN MinIO). */
  MEDIARR_OFFSITE_S3_ALLOW_HTTP: z.enum(["0", "1"]).default("0"),
});

export interface OffsiteBackupConfig {
  endpoint: string;
  bucket: string;
  region: string;
  prefix: string;
  addressing: "path" | "virtual";
  accessKeyId: string;
  secretAccessKey: Secret;
  passphrase: Secret;
}

export interface OidcConfig {
  issuerUrl: string;
  clientId: string;
  clientSecret: Secret | null;
  displayName: string;
  scopes: string[];
  trustedAmr: string[];
  trustedAcr: string[];
}

export interface ReleasePushHmacConfig {
  mode: "off" | "required";
  secret: Secret | null;
  maxSkewSeconds: number;
}

export interface AppConfig {
  env: "development" | "production" | "test";
  host: string;
  port: number;
  dataDir: string;
  mediaRoots?: Partial<
    Record<
      | "movie"
      | "series"
      | "music"
      | "book"
      | "audiobook"
      | "comic"
      | "podcast"
      | "periodical"
      | "creator"
      | "rom"
      | "adult",
      string
    >
  >;
  mediaRootsReadOnly?: boolean;
  captainPilotWrites?: boolean;
  /** isolated post-processor plugins (TODO 212/213); unset = no third-party code runs */
  pluginDir?: string;
  /** Fixed read-only Workbench source registrations; does not configure client path mappings. */
  downloadRoots?: string[];
  /** Explicit subset used only for reviewed, ownership-proven orphan soft-recycle. */
  orphanRecycleDownloadRoots?: string[];
  logLevel: "trace" | "debug" | "info" | "warn" | "error" | "fatal";
  database: { driver: "sqlite"; sqlitePath: string } | { driver: "postgres"; url: Secret };
  /** Restore the recorded pre-migration snapshot when a rolled-back image meets a newer schema. */
  rollbackRestore?: boolean;
  allowPrivateHosts: string[];
  secretKey: Secret;
  /** set during key rotation — old cookies verify, new cookies sign with secretKey */
  secretKeyPrevious: Secret | null;
  /** Required by the setup route when listening beyond loopback. */
  bootstrapToken: Secret | null;
  /** Secure attribute on session cookies (HTTPS deployments — M16 deployment docs) */
  secureCookies: boolean;
  allowInsecureHttp: boolean;
  /** fastify trustProxy value: false (default, untrusted) or an explicit CIDR/IP allow-list */
  trustedProxies: boolean | string[];
  /** Canonical scheme+host+optional-port used by WebAuthn/OIDC; null derives from the browser Origin. */
  publicUrl: string | null;
  /** SN066: read-only Docker socket proxy for *arr discovery; null = discovery unavailable */
  dockerDiscoveryUrl?: string | null;
  /** Optional deployment-configured OIDC provider. Secrets are never exposed through the API. */
  oidc: OidcConfig | null;
  /** Optional Release Push HMAC defense-in-depth configuration. */
  releasePushHmac?: ReleasePushHmacConfig;
  /** Optional encrypted offsite backup target; null when not configured. */
  offsiteBackup?: OffsiteBackupConfig | null;
  webDistDir: string | undefined;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/**
 * Loads and validates configuration from an environment map. Pure apart from secret-key
 * persistence: when MEDIARR_SECRET_KEY is not provided, a generated key is persisted to
 * `<dataDir>/secret.key` so sessions survive restarts (0600 on POSIX; NTFS ACLs apply on Windows).
 */
/** Secret variables that may instead be read from a file (Docker/Kubernetes secrets convention). */
export const FILE_BACKED_SECRETS = [
  "MEDIARR_DB_POSTGRES_URL",
  "MEDIARR_SECRET_KEY",
  "MEDIARR_SECRET_KEY_PREVIOUS",
  "MEDIARR_BOOTSTRAP_TOKEN",
  "MEDIARR_OIDC_CLIENT_SECRET",
  "MEDIARR_RELEASE_PUSH_HMAC_SECRET",
  "MEDIARR_OFFSITE_S3_SECRET_ACCESS_KEY",
  "MEDIARR_OFFSITE_PASSPHRASE",
] as const;
const MAX_SECRET_FILE_BYTES = 64 * 1024;

/**
 * Resolves `<NAME>_FILE` (for example `/run/secrets/mediarr_secret_key`) into `<NAME>`. Setting
 * both is ambiguous and refused; errors name the variable but never echo file contents. A single
 * trailing newline, as written by most secret tooling, is removed.
 */
export function resolveSecretFiles(
  env: NodeJS.ProcessEnv,
  read: (file: string) => Buffer = (file) => readFileSync(file)
): NodeJS.ProcessEnv {
  const resolved: NodeJS.ProcessEnv = { ...env };
  for (const name of FILE_BACKED_SECRETS) {
    const file = env[`${name}_FILE`];
    if (file === undefined || file === "") continue;
    if (env[name] !== undefined && env[name] !== "")
      throw new ConfigError(`Set either ${name} or ${name}_FILE, not both`);
    if (!path.isAbsolute(file)) throw new ConfigError(`${name}_FILE must be an absolute path`);
    let bytes: Buffer;
    try {
      bytes = read(file);
    } catch {
      throw new ConfigError(`${name}_FILE could not be read`);
    }
    if (bytes.length > MAX_SECRET_FILE_BYTES)
      throw new ConfigError(`${name}_FILE exceeds ${MAX_SECRET_FILE_BYTES} bytes`);
    const value = bytes.toString("utf8").replace(/\r?\n$/, "");
    if (!value || /[\r\n\0]/.test(value))
      throw new ConfigError(`${name}_FILE must contain one non-empty line`);
    resolved[name] = value;
    delete resolved[`${name}_FILE`];
  }
  return resolved;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(resolveSecretFiles(env));
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new ConfigError(`Invalid configuration: ${issues}`);
  }
  const e = parsed.data;
  if (e.MEDIARR_CAPTAIN_PILOT_WRITES === "1" &&
      (e.MEDIARR_MEDIA_ROOTS_READ_ONLY !== "1" || e.MEDIARR_MOVIE_ROOT !== "/Films"))
    throw new ConfigError("Captain Fantastic pilot writes require read-only media roots and the /Films movie root.");

  let downloadRoots: string[];
  try {
    const values: unknown = JSON.parse(e.MEDIARR_DOWNLOAD_ROOTS_JSON);
    if (!Array.isArray(values) || values.length > 16) throw new Error("invalid root list");
    downloadRoots = values.map((value: unknown) => {
      if (
        typeof value !== "string" ||
        value.length === 0 ||
        value.length > 4096 ||
        value.trim() !== value ||
        /[\u0000-\u001f\u007f]/.test(value) ||
        !path.isAbsolute(value) ||
        value.split(/[\\/]/).some((part) => part === "." || part === "..")
      )
        throw new Error("invalid directory path");
      const resolved = path.resolve(value);
      if (value !== resolved) throw new Error("noncanonical directory path");
      if (resolved === path.parse(resolved).root) throw new Error("filesystem root forbidden");
      return resolved;
    });
    for (let i = 0; i < downloadRoots.length; i++) {
      for (let j = 0; j < i; j++) {
        const overlaps = (parent: string, child: string) => {
          const relative = path.relative(parent, child);
          return (
            relative === "" ||
            (!path.isAbsolute(relative) && !relative.split(path.sep).includes(".."))
          );
        };
        if (
          overlaps(downloadRoots[i]!, downloadRoots[j]!) ||
          overlaps(downloadRoots[j]!, downloadRoots[i]!)
        ) {
          throw new Error("ambiguous download roots");
        }
      }
    }
  } catch {
    // Never echo malformed input or a resolved path outside the declared application scope.
    throw new ConfigError(
      "Invalid MEDIARR_DOWNLOAD_ROOTS_JSON: expected at most 16 distinct, non-overlapping absolute directory paths"
    );
  }

  let orphanRecycleDownloadRoots: string[];
  try {
    const values: unknown = JSON.parse(e.MEDIARR_ORPHAN_RECYCLE_DOWNLOAD_ROOTS_JSON);
    if (!Array.isArray(values) || values.length > 16 ||
        values.some((value: unknown) => typeof value !== "string" || !downloadRoots.includes(value)) ||
        new Set(values).size !== values.length) throw new Error("invalid managed root subset");
    orphanRecycleDownloadRoots = values;
  } catch {
    throw new ConfigError("Invalid MEDIARR_ORPHAN_RECYCLE_DOWNLOAD_ROOTS_JSON: expected a distinct exact subset of registered download roots");
  }

  const dataDir = path.resolve(e.MEDIARR_DATA_DIR);

  let database: AppConfig["database"];
  if (e.MEDIARR_DB_DRIVER === "postgres") {
    if (!e.MEDIARR_DB_POSTGRES_URL) {
      throw new ConfigError("MEDIARR_DB_DRIVER=postgres requires MEDIARR_DB_POSTGRES_URL");
    }
    database = { driver: "postgres", url: new Secret(e.MEDIARR_DB_POSTGRES_URL) };
  } else {
    database = {
      driver: "sqlite",
      sqlitePath: e.MEDIARR_DB_SQLITE_PATH ?? path.join(dataDir, "mediarr.db"),
    };
  }

  const releasePushHmac = parseReleasePushHmacConfig(e);
  const offsiteBackup = parseOffsiteBackupConfig(e);
  const secretKey = e.MEDIARR_SECRET_KEY
    ? new Secret(e.MEDIARR_SECRET_KEY)
    : new Secret(loadOrCreatePersistedKey(dataDir));

  const publicUrl = parsePublicUrl(e.MEDIARR_PUBLIC_URL);
  const oidc = parseOidcConfig(e, publicUrl);
  if (
    e.MEDIARR_ENV === "production" &&
    !["127.0.0.1", "::1", "localhost"].includes(e.MEDIARR_HOST) &&
    e.MEDIARR_SECURE_COOKIES !== "1" &&
    e.MEDIARR_ALLOW_INSECURE_HTTP !== "1"
  ) {
    throw new ConfigError(
      "A non-loopback production listener requires MEDIARR_SECURE_COOKIES=1 or the explicit MEDIARR_ALLOW_INSECURE_HTTP=1 LAN-only acknowledgement"
    );
  }

  return {
    env: e.MEDIARR_ENV,
    host: e.MEDIARR_HOST,
    port: e.MEDIARR_PORT,
    dataDir,
    mediaRoots: Object.fromEntries(
      Object.entries({
        movie: e.MEDIARR_MOVIE_ROOT,
        series: e.MEDIARR_SERIES_ROOT,
        music: e.MEDIARR_MUSIC_ROOT,
        book: e.MEDIARR_BOOK_ROOT,
        audiobook: e.MEDIARR_AUDIOBOOK_ROOT,
        comic: e.MEDIARR_COMIC_ROOT,
        podcast: e.MEDIARR_PODCAST_ROOT,
        periodical: e.MEDIARR_PERIODICAL_ROOT,
        creator: e.MEDIARR_CREATOR_ROOT,
        rom: e.MEDIARR_GAME_ROOT,
        adult: e.MEDIARR_ADULT_ROOT,
      })
        .filter((entry): entry is [string, string] => entry[1] !== undefined)
        .map(([key, value]) => [key, path.resolve(value)])
    ),
    mediaRootsReadOnly: e.MEDIARR_MEDIA_ROOTS_READ_ONLY === "1",
    captainPilotWrites: e.MEDIARR_CAPTAIN_PILOT_WRITES === "1",
    ...(e.MEDIARR_PLUGIN_DIR ? { pluginDir: path.resolve(e.MEDIARR_PLUGIN_DIR) } : {}),
    downloadRoots,
    orphanRecycleDownloadRoots,
    logLevel: e.MEDIARR_LOG_LEVEL,
    database,
    rollbackRestore: e.MEDIARR_ROLLBACK_RESTORE === "auto",
    allowPrivateHosts: e.MEDIARR_ALLOW_PRIVATE_HOSTS.split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    secretKey,
    secretKeyPrevious: e.MEDIARR_SECRET_KEY_PREVIOUS
      ? new Secret(e.MEDIARR_SECRET_KEY_PREVIOUS)
      : null,
    bootstrapToken: e.MEDIARR_BOOTSTRAP_TOKEN ? new Secret(e.MEDIARR_BOOTSTRAP_TOKEN) : null,
    secureCookies: e.MEDIARR_SECURE_COOKIES === "1",
    allowInsecureHttp: e.MEDIARR_ALLOW_INSECURE_HTTP === "1",
    trustedProxies: parseTrustedProxies(e.MEDIARR_TRUSTED_PROXIES),
    publicUrl,
    dockerDiscoveryUrl: e.MEDIARR_DOCKER_DISCOVERY_URL ?? null,
    oidc,
    releasePushHmac,
    offsiteBackup,
    webDistDir: e.MEDIARR_WEB_DIST ? path.resolve(e.MEDIARR_WEB_DIST) : undefined,
  };
}

function parsePublicUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  const url = new URL(raw);
  const localhost = url.hostname === "localhost";
  if (isIP(url.hostname) !== 0) {
    throw new ConfigError(
      "MEDIARR_PUBLIC_URL must use a hostname, not an IP address (WebAuthn relying-party requirement)"
    );
  }
  if (url.protocol !== "https:" && !(localhost && url.protocol === "http:")) {
    throw new ConfigError("MEDIARR_PUBLIC_URL must use HTTPS (HTTP is allowed only for localhost)");
  }
  if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    throw new ConfigError("MEDIARR_PUBLIC_URL must contain only scheme, host and optional port");
  }
  return url.origin;
}

function parseOidcConfig(
  e: z.infer<typeof envSchema>,
  publicUrl: string | null
): OidcConfig | null {
  const issuer = e.MEDIARR_OIDC_ISSUER_URL;
  const clientId = e.MEDIARR_OIDC_CLIENT_ID;
  if (!issuer && !clientId) return null;
  if (!issuer || !clientId) {
    throw new ConfigError("OIDC requires both MEDIARR_OIDC_ISSUER_URL and MEDIARR_OIDC_CLIENT_ID");
  }
  if (!publicUrl) {
    throw new ConfigError("OIDC requires MEDIARR_PUBLIC_URL so the callback origin is unambiguous");
  }
  const issuerUrl = new URL(issuer);
  const localhost = issuerUrl.hostname === "localhost";
  if (issuerUrl.protocol !== "https:" && !(localhost && issuerUrl.protocol === "http:")) {
    throw new ConfigError(
      "MEDIARR_OIDC_ISSUER_URL must use HTTPS (HTTP is allowed only for localhost)"
    );
  }
  if (issuerUrl.username || issuerUrl.password || issuerUrl.search || issuerUrl.hash) {
    throw new ConfigError("MEDIARR_OIDC_ISSUER_URL cannot contain credentials, query or fragment");
  }
  const scopes = e.MEDIARR_OIDC_SCOPES.split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!scopes.includes("openid")) {
    throw new ConfigError("MEDIARR_OIDC_SCOPES must include the openid scope");
  }
  return {
    // The issuer identifier must byte-match the discovery `issuer` and ID-token `iss` claim
    // (OIDC Core §2 / Discovery §4.3). URL normalization would append "/" to an origin-only
    // issuer (https://accounts.google.com → https://accounts.google.com/) and break that exact
    // comparison, so the operator's configured string is preserved verbatim after validation.
    issuerUrl: issuer,
    clientId,
    clientSecret: e.MEDIARR_OIDC_CLIENT_SECRET ? new Secret(e.MEDIARR_OIDC_CLIENT_SECRET) : null,
    displayName: e.MEDIARR_OIDC_DISPLAY_NAME.trim() || "Single sign-on",
    scopes: [...new Set(scopes)],
    trustedAmr: splitList(e.MEDIARR_OIDC_TRUSTED_AMR),
    trustedAcr: splitList(e.MEDIARR_OIDC_TRUSTED_ACR),
  };
}

function parseReleasePushHmacConfig(e: z.infer<typeof envSchema>): ReleasePushHmacConfig {
  const mode = e.MEDIARR_RELEASE_PUSH_HMAC_MODE;
  const rawSecret = e.MEDIARR_RELEASE_PUSH_HMAC_SECRET;
  if (mode === "required" && !rawSecret) {
    throw new ConfigError(
      "MEDIARR_RELEASE_PUSH_HMAC_MODE=required requires MEDIARR_RELEASE_PUSH_HMAC_SECRET"
    );
  }
  return {
    mode,
    secret: rawSecret ? new Secret(rawSecret) : null,
    maxSkewSeconds: e.MEDIARR_RELEASE_PUSH_HMAC_MAX_SKEW_SECONDS,
  };
}

/** Validate deployment and UI configuration with the same endpoint/credential rules. */
export function parseOffsiteBackupEnvironment(input: Record<string, unknown>): OffsiteBackupConfig | null {
  return parseOffsiteBackupConfig(envSchema.parse(input));
}

function parseOffsiteBackupConfig(e: z.infer<typeof envSchema>): OffsiteBackupConfig | null {
  const fields = {
    MEDIARR_OFFSITE_S3_ENDPOINT: e.MEDIARR_OFFSITE_S3_ENDPOINT,
    MEDIARR_OFFSITE_S3_BUCKET: e.MEDIARR_OFFSITE_S3_BUCKET,
    MEDIARR_OFFSITE_S3_ACCESS_KEY_ID: e.MEDIARR_OFFSITE_S3_ACCESS_KEY_ID,
    MEDIARR_OFFSITE_S3_SECRET_ACCESS_KEY: e.MEDIARR_OFFSITE_S3_SECRET_ACCESS_KEY,
    MEDIARR_OFFSITE_PASSPHRASE: e.MEDIARR_OFFSITE_PASSPHRASE,
  };
  const missing = Object.entries(fields).filter(([, value]) => value === undefined);
  if (missing.length === Object.keys(fields).length) return null;
  if (missing.length)
    throw new ConfigError(
      `Offsite backup is partially configured; also set ${missing.map(([name]) => name).join(", ")}`
    );
  const endpoint = new URL(e.MEDIARR_OFFSITE_S3_ENDPOINT!);
  if (
    endpoint.protocol !== "https:" &&
    !(endpoint.protocol === "http:" && e.MEDIARR_OFFSITE_S3_ALLOW_HTTP === "1")
  )
    throw new ConfigError(
      "MEDIARR_OFFSITE_S3_ENDPOINT must use HTTPS (plain HTTP needs MEDIARR_OFFSITE_S3_ALLOW_HTTP=1)"
    );
  if (
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    endpoint.pathname !== "/"
  )
    throw new ConfigError(
      "MEDIARR_OFFSITE_S3_ENDPOINT must contain only scheme, host and optional port"
    );
  if (e.MEDIARR_OFFSITE_S3_ADDRESSING === "virtual" && e.MEDIARR_OFFSITE_S3_BUCKET!.includes("."))
    throw new ConfigError(
      "A bucket name containing dots cannot use virtual-host addressing over HTTPS; use MEDIARR_OFFSITE_S3_ADDRESSING=path"
    );
  return {
    endpoint: endpoint.origin,
    bucket: e.MEDIARR_OFFSITE_S3_BUCKET!,
    region: e.MEDIARR_OFFSITE_S3_REGION,
    prefix: e.MEDIARR_OFFSITE_S3_PREFIX,
    addressing: e.MEDIARR_OFFSITE_S3_ADDRESSING,
    accessKeyId: e.MEDIARR_OFFSITE_S3_ACCESS_KEY_ID!,
    secretAccessKey: new Secret(e.MEDIARR_OFFSITE_S3_SECRET_ACCESS_KEY!),
    passphrase: new Secret(e.MEDIARR_OFFSITE_PASSPHRASE!),
  };
}

function splitList(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    ),
  ];
}

/** "" → false (untrusted, default); otherwise an explicit comma-separated CIDR/IP allow-list. */
function parseTrustedProxies(raw: string): boolean | string[] {
  const v = raw.trim();
  if (v === "") return false;
  return v
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function loadOrCreatePersistedKey(dataDir: string): string {
  const keyPath = path.join(dataDir, "secret.key");
  if (existsSync(keyPath)) {
    const existing = readFileSync(keyPath, "utf8").trim();
    if (existing.length >= 32) return existing;
  }
  const generated = randomBytes(32).toString("hex");
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(keyPath, generated + "\n", { mode: 0o600 });
  return generated;
}
