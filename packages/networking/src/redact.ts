// A bare `key` parameter (Google APIs, many REST services) is a credential too.
const SENSITIVE_PARAM = /(^key$|api[-_]?key|token|secret|pass(word)?|auth|session|signature|sig)/i;

export const EGRESS_REDACTION_MARKER = "[REDACTED]";

export interface EgressRedactionFinding {
  path: string;
  rule: string;
}

export interface EgressSanitization<T> {
  value: T;
  findings: EgressRedactionFinding[];
}

const SENSITIVE_KEY =
  /(?:password|passwd|secret|token|apikey|credential|cookie|authorization|privatekey|signingkey|encryptionkey|accesskey|sessionkey)/i;
// A webhook URL is commonly the bearer credential itself even when it has no secret-looking query
// parameter (generic targets frequently put the credential in an opaque path). Keep this narrower
// than `/webhook/`: capability/event/status metadata must remain useful operational evidence.
const SENSITIVE_WEBHOOK_KEY = /webhook(?:url|uri|endpoint(?:url|uri)?)$/i;
const DANGEROUS_OBJECT_KEY = /^(?:__proto__|prototype|constructor)$/;
const NON_SECRET_METADATA_KEY =
  /(?:count|remaining|configured|present|enabled|issued|status|riskacknowledged)$/;

function normalizedKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isSensitiveKey(key: string): boolean {
  const normalized = normalizedKey(key);
  // Capability/status fields describe whether a credential exists; they are not the credential.
  // Keeping them is important operational context (and prevents e.g. `hasApiKey: true` becoming a
  // string marker). Token ids and credential-key names are likewise identifiers, not bearer values.
  if (
    /^has(?:password|passwd|secret|token|apikey|credential|cookie|authorization|privatekey|signingkey|encryptionkey|accesskey|sessionkey)/.test(
      normalized
    ) ||
    /^(?:has|supports?)[a-z0-9]*webhook(?:s|url|uri|endpoint(?:url|uri)?)$/.test(normalized) ||
    NON_SECRET_METADATA_KEY.test(normalized) ||
    /^(?:tokenid|credentialkeys|authorizationmode)$/.test(normalized)
  ) {
    return false;
  }
  return (
    SENSITIVE_KEY.test(normalized) ||
    SENSITIVE_WEBHOOK_KEY.test(normalized) ||
    /^(?:auth|pwd|session)$/.test(normalized)
  );
}

/**
 * Redact credentials embedded in free text while retaining useful surrounding diagnostics. This is
 * deliberately stricter than log-only URL redaction: event/attention/outbox text is durable and can
 * later leave the process through SSE, support bundles or notifications.
 */
export function redactSensitiveText(
  input: string,
  marker = EGRESS_REDACTION_MARKER,
  onFinding?: (rule: string) => void
): string {
  return redactSensitiveTextAtDepth(input, marker, onFinding, 0);
}

const MAX_ENCODED_JSON_DEPTH = 8;

function redactSensitiveTextAtDepth(
  input: string,
  marker: string,
  onFinding: ((rule: string) => void) | undefined,
  encodedJsonDepth: number
): string {
  let value = input;
  const replace = (
    pattern: RegExp,
    replacement: string | ((substring: string, ...args: string[]) => string),
    rule: string
  ): void => {
    if (!pattern.test(value)) return;
    pattern.lastIndex = 0;
    onFinding?.(rule);
    value = value.replace(pattern, replacement as string);
  };

  replace(
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    marker,
    "private-key-block"
  );
  replace(/\b(Basic|Bearer)\s+[^\s,;]+/gi, `$1 ${marker}`, "authorization-value");
  replace(/\b(Cookie|Set-Cookie)\s*:\s*[^\r\n]+/gi, `$1: ${marker}`, "cookie-value");
  replace(
    /\b(Authorization|Proxy-Authorization|X-Api-Key|Api-Key)\s*:\s*[^\r\n]+/gi,
    `$1: ${marker}`,
    "credential-header-value"
  );
  replace(
    /([?&](?:api[-_]?key|apikey|token|access[-_]?token|auth|password|passwd|secret|sig|signature)=)[^&#\s]+/gi,
    `$1${marker}`,
    "secret-query-parameter"
  );
  // Database/SMTP/LDAP diagnostics commonly use semicolon-separated key=value connection strings
  // instead of URLs. Keep the key and surrounding message, but never retain the value.
  replace(
    /\b(password|passwd|pwd|api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|secret[-_ ]?key|secret|access[-_ ]?key|account[-_ ]?key|shared[-_ ]?access[-_ ]?signature)\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|\{[^}\r\n]*\}|[^;,&\s]+)/gi,
    `$1=${marker}`,
    "secret-connection-parameter"
  );
  // Provider/client errors sometimes embed an HTTP response body as JSON inside an otherwise
  // useful diagnostic string. At that point the secret is no longer a structural object field, so
  // the recursive key-name guard cannot see it. Cover JSON string properties explicitly while
  // preserving the surrounding response context.
  // Use the same normalized key classifier as structural objects. Enumerating a second, shorter
  // alias list here previously missed JSON-encoded `client_secret` and generic `webhookUrl` fields.
  // Parsing the captured JSON strings also covers escaped key spellings while leaving ordinary
  // capability/status metadata intact. Already-redacted values produce no duplicate finding, which
  // keeps the boundary idempotent for data that crosses EventLog -> incident -> Outbox repeatedly.
  value = value.replace(
    /("((?:\\.|[^"\\])*)"\s*:\s*)("(?:\\.|[^"\\])*")/g,
    (match: string, prefix: string, encodedKey: string, encodedValue: string) => {
      let key: unknown;
      let propertyValue: unknown;
      try {
        key = JSON.parse(`"${encodedKey}"`);
        propertyValue = JSON.parse(encodedValue);
      } catch {
        return match;
      }
      if (typeof key !== "string") return match;
      if (!isSensitiveKey(key)) {
        if (typeof propertyValue !== "string") return match;
        if (encodedJsonDepth >= MAX_ENCODED_JSON_DEPTH) {
          // A JSON string recursively containing more JSON is not useful operator evidence at this
          // depth. If it still looks encoded, fail closed instead of allowing arbitrary nesting to
          // bypass the key classifier or exhaust the stack.
          if (/^\s*[\[{]/.test(propertyValue)) {
            onFinding?.("encoded-json-depth-limit");
            return `${prefix}${JSON.stringify(marker)}`;
          }
          return match;
        }
        const safeNestedValue = redactSensitiveTextAtDepth(
          propertyValue,
          marker,
          onFinding,
          encodedJsonDepth + 1
        );
        return safeNestedValue === propertyValue
          ? match
          : `${prefix}${JSON.stringify(safeNestedValue)}`;
      }
      if (
        propertyValue === "" ||
        (typeof propertyValue === "string" &&
          [marker, "[redacted]", "REDACTED", "•••"].includes(propertyValue))
      ) {
        return match;
      }
      onFinding?.("secret-json-property");
      return `${prefix}${JSON.stringify(marker)}`;
    }
  );
  replace(
    /(https?:\/\/(?:discord(?:app)?\.com)\/api\/webhooks\/[^/\s]+\/)[^/?#\s]+/gi,
    `$1${marker}`,
    "discord-webhook-credential"
  );
  replace(
    /(https?:\/\/hooks\.slack\.com\/services\/)[^?#\s]+/gi,
    `$1${marker}`,
    "slack-webhook-credential"
  );
  replace(
    /(https?:\/\/api\.telegram\.org\/bot)[^/?#\s]+/gi,
    `$1${marker}`,
    "telegram-bot-credential"
  );
  replace(
    /\b(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|glpat-[A-Za-z0-9_-]{16,})\b/g,
    marker,
    "vendor-token-prefix"
  );
  replace(/\bey[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, marker, "jwt");
  replace(/\benc:v\d+:[A-Za-z0-9+/_=:.~-]+/g, marker, "sealed-secret-envelope");

  // URL userinfo can occur inside an otherwise useful error. Redact only the credentials, keeping
  // scheme/host/path so an operator can still identify the failing endpoint.
  replace(
    /([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/@:]*:)?[^\s/@]+@/gi,
    `$1${marker}@`,
    "url-with-credentials"
  );
  return value;
}

/**
 * The structural persistence/egress boundary used by events, attention, outbox and health output.
 * It is JSON-safe, idempotent, bounded, cycle-aware, and understands Error objects whose useful
 * fields are otherwise non-enumerable. Callers should persist/deliver only `value`.
 */
export function sanitizeForEgress<T>(
  input: T,
  options: { marker?: string; maxDepth?: number; maxNodes?: number } = {}
): EgressSanitization<T> {
  const marker = options.marker ?? EGRESS_REDACTION_MARKER;
  const maxDepth = options.maxDepth ?? 32;
  const maxNodes = options.maxNodes ?? 10_000;
  const findings: EgressRedactionFinding[] = [];
  const seen = new WeakSet<object>();
  let nodes = 0;

  const finding = (path: string, rule: string): void => {
    findings.push({ path, rule });
  };
  const walk = (node: unknown, path: string, key: string | null, depth: number): unknown => {
    nodes++;
    if (nodes > maxNodes) {
      finding(path, "node-limit");
      return marker;
    }
    if (depth > maxDepth) {
      finding(path, "depth-limit");
      return marker;
    }
    if (
      key !== null &&
      isSensitiveKey(key) &&
      !(typeof node === "string" && [marker, "[redacted]", "REDACTED", "•••"].includes(node))
    ) {
      if (node !== null && node !== "" && node !== undefined) finding(path, "secret-key-name");
      return node === null || node === "" || node === undefined ? node : marker;
    }
    if (typeof node === "string") {
      if (node === marker) return node;
      return redactSensitiveText(node, marker, (rule) => finding(path, rule));
    }
    if (typeof node === "bigint") return node.toString();
    if (typeof node === "function" || typeof node === "symbol") {
      finding(path, "non-json-value");
      return marker;
    }
    if (!node || typeof node !== "object") return node;
    if (seen.has(node)) {
      finding(path, "circular-reference");
      return marker;
    }
    seen.add(node);
    if (node instanceof Date) {
      if (Number.isNaN(node.getTime())) {
        finding(path, "invalid-date");
        return marker;
      }
      return node.toISOString();
    }
    if (node instanceof URL) {
      return redactSensitiveText(node.toString(), marker, (rule) => finding(path, rule));
    }
    if (node instanceof Uint8Array) {
      finding(path, "binary-value");
      return marker;
    }
    if (node instanceof Error) {
      const error = node as Error & { code?: unknown; status?: unknown; cause?: unknown };
      const out: Record<string, unknown> = {
        name: walk(error.name, `${path}${path ? "." : ""}name`, "name", depth + 1),
        message: walk(error.message, `${path}${path ? "." : ""}message`, "message", depth + 1),
      };
      if (error.code !== undefined)
        out["code"] = walk(error.code, `${path}.code`, "code", depth + 1);
      if (error.status !== undefined)
        out["status"] = walk(error.status, `${path}.status`, "status", depth + 1);
      if (error.cause !== undefined)
        out["cause"] = walk(error.cause, `${path}.cause`, "cause", depth + 1);
      return out;
    }
    if (node instanceof Map) {
      return [...node.entries()].map(([mapKey, value], index) => {
        const itemPath = `${path}${path ? "." : ""}${index}`;
        const safeKey = walk(mapKey, `${itemPath}.0`, null, depth + 1);
        const valueKey = typeof mapKey === "string" ? mapKey : null;
        const safeValue = walk(value, `${itemPath}.1`, valueKey, depth + 1);
        return [safeKey, safeValue];
      });
    }
    if (node instanceof Set) {
      return [...node].map((value, index) =>
        walk(value, `${path}${path ? "." : ""}${index}`, null, depth + 1)
      );
    }
    if (Array.isArray(node)) {
      return node.map((value, index) =>
        walk(value, `${path}${path ? "." : ""}${index}`, key, depth + 1)
      );
    }
    const out: Record<string, unknown> = {};
    let childKeys: string[];
    try {
      // Object.keys itself is side-effect free for ordinary objects and, unlike Object.entries,
      // does not invoke accessors before our per-property error boundary. A hostile Proxy can still
      // throw while enumerating, so that case fails closed as one redacted value.
      childKeys = Object.keys(node);
    } catch {
      finding(path, "unreadable-object");
      return marker;
    }
    for (const childKey of childKeys) {
      if (DANGEROUS_OBJECT_KEY.test(childKey)) {
        finding(`${path}${path ? "." : ""}${childKey}`, "dangerous-object-key");
        continue;
      }
      const childPath = `${path}${path ? "." : ""}${childKey}`;
      try {
        const value = (node as Record<string, unknown>)[childKey];
        out[childKey] = walk(value, childPath, childKey, depth + 1);
      } catch {
        finding(childPath, "unreadable-value");
        out[childKey] = marker;
      }
    }
    return out;
  };

  try {
    return { value: walk(input, "", null, 0) as T, findings };
  } catch {
    finding("", "unreadable-value");
    return { value: marker as T, findings };
  }
}

/** URL safe for logs: sensitive query values replaced, userinfo dropped. */
export function redactUrl(raw: string | URL): string {
  let url: URL;
  try {
    url = new URL(String(raw));
  } catch {
    return "[unparseable-url]";
  }
  url.username = "";
  url.password = "";
  for (const key of [...url.searchParams.keys()]) {
    if (SENSITIVE_PARAM.test(key)) url.searchParams.set(key, "REDACTED");
  }
  return url.toString();
}

const SENSITIVE_HEADER =
  /^(authorization|cookie|set-cookie|x-api-key|api-key|proxy-authorization)$/i;

/** Header map safe for logs. */
export function redactHeaders(headers: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = SENSITIVE_HEADER.test(k) ? "REDACTED" : v;
  }
  return out;
}
