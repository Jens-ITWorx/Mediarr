/**
 * Automated sensitive-value scan (§20).
 *
 * Redaction by KEY name only protects the fields somebody remembered to name carefully. This scans
 * the VALUES, so a token that reaches a support bundle through a field nobody thought about — a new
 * column, an error message quoting a URL, a provider payload echoed back — is caught before the
 * document leaves the server.
 *
 * The rules are deliberately shaped around things that are secret BY CONSTRUCTION, not around
 * "looks random": Mediarr is full of legitimate high-entropy strings (infohashes, UUIDs, content
 * hashes, base64 covers), and a scanner that flags those would be turned off within a day.
 */

import { sanitizeForEgress } from "@mediarr/networking";

export interface SecretFinding {
  /** dotted path within the document, e.g. `integrations.2.lastHealth.detail` */
  path: string;
  /** which rule matched — named so a reader can judge the call rather than trust it */
  rule: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** infohashes (40 hex / 64 hex), checksums, and other hex identifiers Mediarr legitimately carries */
const HEX_ID = /^[0-9a-f]{8,128}$/i;

interface Rule {
  name: string;
  test: (value: string) => boolean;
}

/**
 * Every rule searches the WHOLE string rather than anchoring at its start: the realistic leak is a
 * credential embedded in a message ("request failed: https://user:pw@host/…"), not a field that
 * politely contains nothing else.
 */
const RULES: Rule[] = [
  {
    // A URL that carries its own credentials is a credential, wherever it appears.
    name: "url-with-credentials",
    test: (v) => /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i.test(v),
  },
  {
    // ...and so is one with a secret in the query string, which is how most webhook/API URLs leak.
    name: "url-with-secret-query",
    test: (v) =>
      /https?:\/\/\S*[?&](api[_-]?key|apikey|token|access[_-]?token|auth|password|passwd|secret|sig|signature)=[^&\s]{6,}/i.test(
        v
      ),
  },
  {
    name: "private-key-block",
    test: (v) => /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(v),
  },
  {
    // A JWT is three base64url segments; the middle one always starts with the JSON "{" -> "ey".
    name: "jwt",
    test: (v) => /\bey[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/.test(v),
  },
  {
    // Vendor-prefixed tokens announce themselves. Cheap to check, no false positives in practice.
    name: "vendor-token-prefix",
    test: (v) =>
      /\b(sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|glpat-[A-Za-z0-9_-]{16,})\b/.test(
        v
      ),
  },
  {
    // Authorization header values, JWT-shaped ones included (so dots are allowed here).
    name: "auth-header-value",
    test: (v) => /\b(Basic|Bearer)\s+[A-Za-z0-9+/=._-]{16,}/.test(v),
  },
  {
    // Sealed secrets: the storage envelope written by SecretBox. If one of these ever reaches a
    // bundle it is not exploitable without the master key, but it has no business being there.
    name: "sealed-secret-envelope",
    test: (v) => /\benc:v\d+:/.test(v),
  },
];

/** Keys whose VALUE is a secret regardless of what it looks like. */
const SECRET_KEY =
  /(password|passwd|secret|token|api[_-]?key|apikey|credential|cookie|authorization|private[_-]?key|session)/i;

/** Values that are legitimately high-entropy in this product and must not be flagged. */
function isKnownBenign(value: string): boolean {
  return UUID.test(value) || HEX_ID.test(value);
}

/**
 * Walk a document and report anything that looks like a credential. `redact` replaces every finding
 * in place; the caller decides whether to fail or to ship the redacted document with a report.
 */
export function scanForSecrets(
  value: unknown,
  options: { redact?: boolean } = {}
): { findings: SecretFinding[]; value: unknown } {
  const findings: SecretFinding[] = [];

  const walk = (node: unknown, path: string, key: string | null): unknown => {
    if (typeof node === "string") {
      if (key !== null && SECRET_KEY.test(key) && node.length > 0) {
        findings.push({ path, rule: "secret-key-name" });
        return options.redact ? "[redacted]" : node;
      }
      if (!isKnownBenign(node)) {
        for (const rule of RULES) {
          if (rule.test(node)) {
            findings.push({ path, rule: rule.name });
            return options.redact ? "[redacted]" : node;
          }
        }
      }
      return node;
    }
    if (Array.isArray(node)) {
      return node.map((item, i) => walk(item, `${path}${path ? "." : ""}${i}`, key));
    }
    if (node && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        out[k] = walk(v, `${path}${path ? "." : ""}${k}`, k);
      }
      return out;
    }
    return node;
  };

  const scanned = walk(value, "", null);
  // Reuse the structural egress boundary as a final pass while retaining this scanner's independent
  // whole-value heuristics as defense-in-depth. The two finding sets make gaps visible instead of
  // letting support-bundle success depend on one list of patterns.
  const central = sanitizeForEgress(scanned, { marker: "[redacted]" });
  for (const candidate of central.findings) {
    if (
      !findings.some(
        (finding) => finding.path === candidate.path && finding.rule === candidate.rule
      )
    ) {
      findings.push(candidate);
    }
  }
  return { findings, value: options.redact ? central.value : scanned };
}
