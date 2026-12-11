import { existsSync, readFileSync } from "node:fs";

/**
 * Download-client configuration truth (master TODO 181–183): findings an operator can act on,
 * derived from the stored configuration and the container context — never from a guess about
 * what "should" work. Each finding says what is wrong and what to do.
 */
export type ClientFindingCode = "localhost-in-container" | "duplicate-endpoint" | "unusual-subnet" | "never-tested";

export interface ClientFinding {
  code: ClientFindingCode;
  severity: "warning" | "info";
  message: string;
  /** ids of the other clients involved (duplicates) */
  related?: string[];
}

export interface ClientConfigRow {
  id: string;
  name: string;
  kind: string;
  enabled: boolean;
  host: string | null;
  port: number | null;
  useSsl: boolean;
  urlBase: string | null;
}

/** Whether this process runs inside a container (Docker/containerd/Kubernetes); overridable for tests. */
export function runsInContainer(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.MEDIARR_IN_CONTAINER === "1" || env.MEDIARR_IN_CONTAINER === "true") return true;
  if (env.MEDIARR_IN_CONTAINER === "0" || env.MEDIARR_IN_CONTAINER === "false") return false;
  if (process.platform !== "linux") return false;
  try {
    if (existsSync("/.dockerenv")) return true;
    const cgroup = readFileSync("/proc/1/cgroup", "utf8");
    return /docker|containerd|kubepods|podman|lxc/.test(cgroup);
  } catch {
    return false;
  }
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "0.0.0.0"]);

function isLoopback(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return LOOPBACK.has(h) || h.startsWith("127.");
}

/**
 * Network prefix of a private IPv4 address (/24 for 192.168.x, /16 for 10.x and 172.16–31.x),
 * or null for names and public/IPv6 addresses.
 */
function privateV4Prefix(host: string): string | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host.trim());
  if (!m) return null;
  const [a, b, c] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (a === 192 && b === 168) return `192.168.${c}`;
  if (a === 10 || (a === 172 && b >= 16 && b <= 31)) return `${a}.${b}`;
  return null;
}

function endpointKey(row: ClientConfigRow): string | null {
  if (!row.host) return null;
  return `${row.kind}|${row.host.trim().toLowerCase()}|${row.port ?? ""}|${row.useSsl ? "s" : ""}|${(row.urlBase ?? "").trim().toLowerCase()}`;
}

export function diagnoseDownloadClients(
  rows: ClientConfigRow[],
  context: { inContainer: boolean; testedIds: Set<string> }
): Map<string, ClientFinding[]> {
  const out = new Map<string, ClientFinding[]>();
  const push = (id: string, f: ClientFinding) => out.set(id, [...(out.get(id) ?? []), f]);

  // duplicates: same kind + endpoint
  const byEndpoint = new Map<string, ClientConfigRow[]>();
  for (const r of rows) {
    const key = endpointKey(r);
    if (key) byEndpoint.set(key, [...(byEndpoint.get(key) ?? []), r]);
  }
  for (const group of byEndpoint.values()) {
    if (group.length < 2) continue;
    for (const r of group) {
      const others = group.filter((o) => o.id !== r.id);
      const enabledOthers = others.filter((o) => o.enabled);
      push(r.id, {
        code: "duplicate-endpoint",
        severity: r.enabled && enabledOthers.length > 0 ? "warning" : "info",
        related: others.map((o) => o.id),
        message:
          r.enabled && enabledOthers.length > 0
            ? `Points at the same ${r.kind} endpoint as ${enabledOthers.map((o) => `“${o.name}”`).join(", ")}. Two enabled entries for one client double-count its queue and split priorities — keep one and disable or delete the other.`
            : `Same ${r.kind} endpoint as ${others.map((o) => `“${o.name}”`).join(", ")}; only one of them is enabled, so this is a leftover to delete.`,
      });
    }
  }

  // loopback inside a container is Mediarr itself
  for (const r of rows) {
    if (r.host && context.inContainer && isLoopback(r.host)) {
      push(r.id, {
        code: "localhost-in-container",
        severity: r.enabled ? "warning" : "info",
        message: `“${r.host}” inside the Mediarr container is Mediarr itself, not ${r.kind}. Use the Docker host's LAN address or host.docker.internal (and the client's published port).`,
      });
    }
  }

  // an address on a different private network than every other client (typical for a stale copy)
  const prefixes = rows.map((r) => (r.host ? privateV4Prefix(r.host) : null));
  const known = prefixes.filter((p): p is string => p != null);
  if (new Set(known).size > 1) {
    rows.forEach((r, i) => {
      const mine = prefixes[i];
      if (!mine) return;
      const others = known.filter((_, j) => j !== i || prefixes[j] !== mine);
      const sameAsAnother = rows.some((o, j) => j !== i && prefixes[j] === mine);
      if (!sameAsAnother && others.length > 0) {
        push(r.id, {
          code: "unusual-subnet",
          severity: "info",
          message: `${r.host} is on a different private network (${mine}.x) than every other client. If this client moved, update the address; if the entry is stale, delete it.`,
        });
      }
    });
  }

  for (const r of rows) {
    if (r.enabled && !context.testedIds.has(r.id)) {
      push(r.id, {
        code: "never-tested",
        severity: "info",
        message: "Never tested from Mediarr — run a connection test so the health state is evidence, not configuration.",
      });
    }
  }
  return out;
}
