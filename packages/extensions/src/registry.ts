import {
  EXTENSION_API_VERSION,
  EXTENSION_KINDS,
  EXTENSION_PERMISSIONS,
  type BuiltinExtension,
  type ConfigSchema,
  type ConfigValidation,
  type ExtensionHealth,
  type ExtensionManifest,
  type ExtensionPermission,
  type ExtensionStatus,
  type JsonPrimitive,
  type JsonValue,
  type ManifestValidation,
} from "./types.js";

const ID = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
const SEMVER =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SECRET = /^[A-Z][A-Z0-9_]{1,127}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function primitiveEqual(a: JsonPrimitive, b: unknown): boolean {
  return a === b && (typeof a !== "number" || Number.isFinite(a));
}

function validateSchema(schema: ConfigSchema, at: string, errors: string[]): void {
  if (schema.type === "object") {
    if (schema.items) errors.push(`${at}: object schemas cannot contain items`);
    if (schema.required?.some((key) => !schema.properties?.[key]))
      errors.push(`${at}: required key has no property schema`);
    for (const [key, child] of Object.entries(schema.properties ?? {}))
      validateSchema(child, `${at}.${key}`, errors);
  } else if (schema.type === "array") {
    if (!schema.items) errors.push(`${at}: array schemas require items`);
    else validateSchema(schema.items, `${at}[]`, errors);
    if (schema.properties || schema.required)
      errors.push(`${at}: array schemas cannot contain object fields`);
  } else if (schema.properties || schema.required || schema.items) {
    errors.push(`${at}: scalar schemas cannot contain object or array fields`);
  }

  if (schema.enum && schema.enum.length === 0) errors.push(`${at}: enum cannot be empty`);
}

const COMPARATOR = /^(>=|<=|>|<|=)?(\d+)\.(\d+)\.(\d+)$/;

function versionParts(version: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/**
 * Plugin compatibility (TODO 264): does `version` satisfy every comparator in `range`? A
 * pre-release/dev build (0.0.0-dev+…) is compared by its numeric core. A malformed range is never
 * satisfied, so an unreadable constraint fails closed.
 */
export function satisfiesMediarrVersions(range: string, version: string): boolean {
  const current = versionParts(version);
  if (!current) return false;
  const prerelease = /^\d+\.\d+\.\d+-/.test(version);
  const comparators = range.trim().split(/\s+/).filter(Boolean);
  if (comparators.length === 0) return false;
  return comparators.every((comparator) => {
    const match = COMPARATOR.exec(comparator);
    if (!match) return false;
    const wanted: [number, number, number] = [Number(match[2]), Number(match[3]), Number(match[4])];
    // a pre-release (1.2.3-rc.1) ranks just below its release (1.2.3)
    const order =
      current[0] - wanted[0] ||
      current[1] - wanted[1] ||
      current[2] - wanted[2] ||
      (prerelease ? -0.5 : 0);
    switch (match[1] ?? "=") {
      case ">=":
        return order >= 0;
      case "<=":
        return order <= 0;
      case ">":
        return order > 0;
      case "<":
        return order < 0;
      default:
        return order === 0;
    }
  });
}

export function validateManifest(
  manifest: ExtensionManifest,
  mediarrVersion?: string
): ManifestValidation {
  const errors: string[] = [];
  if (manifest.mediarrVersions !== undefined && mediarrVersion !== undefined) {
    if (!satisfiesMediarrVersions(manifest.mediarrVersions, mediarrVersion))
      errors.push(
        `not compatible with Mediarr ${mediarrVersion} (requires ${manifest.mediarrVersions})`
      );
  }
  if (!ID.test(manifest.id)) errors.push("id must be a lower-case dotted or dashed identifier");
  if (!manifest.displayName.trim()) errors.push("displayName is required");
  if (!SEMVER.test(manifest.version)) errors.push("version must be semantic versioning");
  if (manifest.apiVersion !== EXTENSION_API_VERSION)
    errors.push(`unsupported API version ${manifest.apiVersion}`);
  if (manifest.kinds.length === 0) errors.push("at least one extension kind is required");
  if (new Set(manifest.kinds).size !== manifest.kinds.length)
    errors.push("extension kinds must be unique");
  if (manifest.kinds.some((kind) => !EXTENSION_KINDS.includes(kind)))
    errors.push("contains an unsupported extension kind");
  if (new Set(manifest.capabilities).size !== manifest.capabilities.length)
    errors.push("capabilities must be unique");
  if (manifest.capabilities.some((capability) => !/^[a-z][a-z0-9-]{1,63}$/.test(capability))) {
    errors.push("capabilities must be lower-case identifiers");
  }
  if (new Set(manifest.permissions).size !== manifest.permissions.length)
    errors.push("permissions must be unique");
  if (manifest.permissions.some((permission) => !EXTENSION_PERMISSIONS.includes(permission)))
    errors.push("contains an unsupported permission");
  if (new Set(manifest.secretKeys ?? []).size !== (manifest.secretKeys?.length ?? 0))
    errors.push("secret keys must be unique");
  if ((manifest.secretKeys ?? []).some((key) => !SECRET.test(key)))
    errors.push("secret keys must be upper-case identifiers");
  if ((manifest.secretKeys?.length ?? 0) > 0 && !manifest.permissions.includes("secrets")) {
    errors.push("secret declarations require the secrets permission");
  }
  if (manifest.homepage && !/^https:\/\//.test(manifest.homepage))
    errors.push("homepage must use HTTPS");
  validateSchema(manifest.configSchema, "config", errors);
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

function validateValue(schema: ConfigSchema, value: unknown, at: string, errors: string[]): void {
  const matches =
    (schema.type === "object" && isPlainObject(value)) ||
    (schema.type === "array" && Array.isArray(value)) ||
    (schema.type === "string" && typeof value === "string") ||
    (schema.type === "number" && typeof value === "number" && Number.isFinite(value)) ||
    (schema.type === "integer" && typeof value === "number" && Number.isInteger(value)) ||
    (schema.type === "boolean" && typeof value === "boolean");
  if (!matches) {
    errors.push(`${at}: expected ${schema.type}`);
    return;
  }
  if (schema.enum && !schema.enum.some((item) => primitiveEqual(item, value)))
    errors.push(`${at}: not an allowed value`);
  if (schema.type === "object") {
    const object = value as Record<string, unknown>;
    for (const required of schema.required ?? [])
      if (!(required in object)) errors.push(`${at}.${required}: required`);
    for (const [key, child] of Object.entries(schema.properties ?? {}))
      if (key in object) validateValue(child, object[key], `${at}.${key}`, errors);
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(object))
        if (!schema.properties?.[key]) errors.push(`${at}.${key}: not allowed`);
    }
  }
  if (schema.type === "array")
    (value as unknown[]).forEach((item, index) =>
      validateValue(schema.items!, item, `${at}[${index}]`, errors)
    );
}

export function validateConfig(schema: ConfigSchema, config: JsonValue): ConfigValidation {
  const errors: string[] = [];
  validateValue(schema, config, "config", errors);
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

type Registered = { extension: BuiltinExtension; status: ExtensionStatus };

export class ExtensionRegistry {
  readonly #extensions = new Map<string, Registered>();

  constructor(
    private readonly options: {
      healthTimeoutMs?: number;
      now?: () => Date;
      /** the running Mediarr version, checked against each manifest's `mediarrVersions` */
      mediarrVersion?: string;
    } = {}
  ) {}

  /** Validation failures are returned, never thrown into the core startup path. */
  register(extension: BuiltinExtension): ManifestValidation {
    const validation = validateManifest(extension.manifest, this.options.mediarrVersion);
    if (!validation.ok) return validation;
    if (this.#extensions.has(extension.manifest.id))
      return { ok: false, errors: [`duplicate extension id ${extension.manifest.id}`] };
    this.#extensions.set(extension.manifest.id, {
      extension,
      status: extension.health
        ? {
            id: extension.manifest.id,
            state: "unavailable",
            detail: "health not checked",
            checkedAt: null,
            failures: 0,
          }
        : {
            id: extension.manifest.id,
            state: "healthy",
            detail: "registered built-in; instance health is reported by its owning subsystem",
            checkedAt: null,
            failures: 0,
          },
    });
    return { ok: true };
  }

  manifests(): ExtensionManifest[] {
    return [...this.#extensions.values()].map(({ extension }) => extension.manifest);
  }

  statuses(): ExtensionStatus[] {
    return [...this.#extensions.values()].map(({ status }) => ({ ...status }));
  }

  validateConfig(id: string, config: JsonValue): ConfigValidation {
    const registered = this.#extensions.get(id);
    return registered
      ? validateConfig(registered.extension.manifest.configSchema, config)
      : { ok: false, errors: [`unknown extension ${id}`] };
  }

  /** A host may grant fewer permissions, never more than the reviewed manifest declared. */
  authorize(id: string, granted: readonly ExtensionPermission[]): ManifestValidation {
    const registered = this.#extensions.get(id);
    if (!registered) return { ok: false, errors: [`unknown extension ${id}`] };
    const requested = new Set(registered.extension.manifest.permissions);
    const excess = granted.filter((permission) => !requested.has(permission));
    return excess.length === 0
      ? { ok: true }
      : { ok: false, errors: [`permissions not declared by ${id}: ${excess.join(", ")}`] };
  }

  async checkHealth(id: string): Promise<ExtensionStatus> {
    const registered = this.#extensions.get(id);
    if (!registered)
      return {
        id,
        state: "unavailable",
        detail: "unknown extension",
        checkedAt: null,
        failures: 0,
      };
    const now = (this.options.now ?? (() => new Date()))().toISOString();
    const check = registered.extension.health;
    if (!check)
      return this.#record(
        registered,
        { state: "healthy", detail: "no health check declared" },
        now
      );

    const controller = new AbortController();
    const timeoutMs = this.options.healthTimeoutMs ?? 5_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race<ExtensionHealth>([
        check(controller.signal),
        new Promise<ExtensionHealth>((resolve) => {
          timer = setTimeout(() => {
            controller.abort();
            resolve({ state: "degraded", detail: `health check timed out after ${timeoutMs}ms` });
          }, timeoutMs);
        }),
      ]);
      return this.#record(registered, result, now);
    } catch (error) {
      // An adapter error is data for its own health status, never a process-level failure.
      return this.#record(
        registered,
        {
          state: "unavailable",
          detail: error instanceof Error ? error.message : "health check failed",
        },
        now
      );
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  #record(registered: Registered, health: ExtensionHealth, checkedAt: string): ExtensionStatus {
    const failures = health.state === "healthy" ? 0 : registered.status.failures + 1;
    registered.status = {
      id: registered.extension.manifest.id,
      state: health.state,
      detail: health.detail ?? null,
      checkedAt,
      failures,
    };
    return { ...registered.status };
  }
}
