import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  overviewDay,
  overviewWeekEnd,
  publicOverviewScope,
  readPeriodicSnapshot,
  periodicOverviewQueries,
} from "./periodic-overview-core.js";
const nonce = "11111111-1111-4111-8111-111111111111";
const scope = { userId: "actor-1", role: "admin" as const, adult: false as const };
const session = () => ({
  user: { id: scope.userId, username: "private-name", role: scope.role },
  expiresAt: new Date(Date.now() + 3600000).toISOString(),
  mfaRequired: false,
  mfaVerifiedAt: null,
  mfaEnrollmentRequired: false,
  stepUpExpiresAt: null,
  mfaPolicy: "optional",
});
const config = { version: 1, enabled: true, nonce, scope };
function calendar() {
  const day = overviewDay();
  return {
    range: { start: day, end: overviewWeekEnd(day) },
    bookAnnouncementsIncomplete: false,
    entries: [
      {
        id: "movie-1",
        domain: "movie",
        date: day,
        at: null,
        releaseType: "digital",
        title: "A title",
        detail: "private provider context",
        parentId: "movie-1",
        route: "/movies/movie-1",
        status: "downloaded",
        monitored: true,
        hasFile: true,
        posterUrl: "https://untrusted.test/token?key=secret",
      },
    ],
    counts: {
      total: 1,
      byDomain: { movie: 1, episode: 0, comic: 0, podcast: 0, audiobook: 0, book: 0 },
      byStatus: { downloaded: 1, missing: 0, unaired: 0, unmonitored: 0 },
    },
  };
}
function downloads() {
  return {
    downloads: [
      {
        id: "grab-1",
        title: "A title",
        status: "downloading",
        progress: 0.2,
        grabbedAt: new Date().toISOString(),
        completedAt: null,
        failureReason: "secret native error",
        downloadClientId: "private-client",
        externalClientJobId: "native-id",
        resourceRef: "movie:private-ref",
        correlationId: "private-correlation",
        posterUrl: "https://remote.test/poster?secret=key",
      },
    ],
    total: 1,
    nextCursor: "private-cursor",
  };
}
type Ports = {
  loadConfig: () => Promise<unknown>;
  read: (path: string) => Promise<unknown>;
  commit: (_config: unknown, snapshot: unknown, reason?: string) => Promise<boolean>;
  forget: () => Promise<void>;
};
function worker() {
  const handlers = new Map<string, (event: unknown) => void>();
  const workerSelf = {
    location: { origin: "https://mediarr.example" },
    addEventListener: (name: string, handler: (event: unknown) => void) =>
      handlers.set(name, handler),
    clients: { matchAll: async () => [] },
  };
  const context = {
    self: workerSelf,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    setTimeout,
    clearTimeout,
    console,
  };
  return {
    refresh: runInNewContext(
      readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8") +
        "\nrefreshPeriodicOverview",
      context
    ) as (ports: Ports) => Promise<void>,
    handlers,
  };
}
async function run(overrides: Partial<Ports> = {}) {
  const paths: string[] = [],
    writes: { snapshot: unknown; reason: string | undefined }[] = [],
    forgot: string[] = [];
  const ports: Ports = {
    loadConfig: async () => config,
    read: async (path) => {
      paths.push(path);
      return path === "/auth/session"
        ? session()
        : path.startsWith("/calendar?")
          ? calendar()
          : downloads();
    },
    commit: async (_config, snapshot, reason) => {
      writes.push({ snapshot, reason });
      return true;
    },
    forget: async () => {
      forgot.push("forgot");
    },
    ...overrides,
  };
  await worker().refresh(ports);
  return { paths, writes, forgot };
}
describe("periodic public overview background reads", () => {
  it("does nothing without the explicit device opt-in", async () => {
    const result = await run({ loadConfig: async () => null });
    expect(result.paths).toEqual([]);
    expect(result.writes).toEqual([]);
  });
  it("reads exactly two public overviews between fresh session witnesses and removes private protocol fields", async () => {
    const result = await run();
    expect(result.paths).toHaveLength(4);
    expect(result.paths[0]).toBe("/auth/session");
    expect(result.paths[3]).toBe("/auth/session");
    expect(result.paths[1]).toMatch(/^\/calendar\?start=.*&end=.*&monitored=monitored$/);
    expect(result.paths[2]).toBe("/downloads?state=active&limit=50");
    const value = readPeriodicSnapshot(result.writes[0]?.snapshot, scope);
    expect(value).not.toBeNull();
    expect(value?.weekly.entries[0]?.detail).toBeNull();
    expect(value?.downloads.downloads[0]?.downloadClientId).toBeNull();
    expect(JSON.stringify(value)).not.toMatch(
      /private-name|secret|private-client|native-id|private-ref|private-correlation|private-cursor|remote.test|untrusted.test/
    );
    expect(periodicOverviewQueries(value!)).toHaveLength(3);
  });
  it.each(["actor", "role", "adult", "mfa", "expired"])(
    "forgets consent instead of committing after %s scope drift",
    async (kind) => {
      let reads = 0;
      const result = await run({
        read: async (path) => {
          if (path !== "/auth/session")
            return path.startsWith("/calendar?") ? calendar() : downloads();
          const s = session();
          if (++reads === 2) {
            if (kind === "actor") s.user.id = "other";
            if (kind === "role") Object.assign(s.user, { role: "user" });
            if (kind === "adult") Object.assign(s, { features: { adult: true } });
            if (kind === "mfa") s.mfaRequired = true;
            if (kind === "expired") s.expiresAt = "2000-01-01T00:00:00Z";
          }
          return s;
        },
      });
      expect(result.forgot).toEqual(["forgot"]);
      expect(result.writes).toEqual([]);
    }
  );
  it("refuses Adult scope before requesting any overview", async () => {
    const result = await run({ read: async () => ({ ...session(), features: { adult: true } }) });
    expect(result.forgot).toHaveLength(1);
    expect(result.writes).toEqual([]);
  });
  it("clears after authentication refusal but retains an older record on transient failure", async () => {
    const auth = Object.assign(new Error(), { overviewReason: "scope" });
    const result = await run({
      read: async () => {
        throw auth;
      },
    });
    expect(result.forgot).toHaveLength(1);
    expect(result.writes).toEqual([]);
    const transient = await run({
      read: async () => {
        throw new Error("private upstream URL");
      },
    });
    expect(transient.forgot).toEqual([]);
    expect(transient.writes).toEqual([{ snapshot: null, reason: "network" }]);
  });
  it("never commits malformed, over-budget, Adult or duplicate download rows", async () => {
    for (const data of [
      { ...downloads(), total: 0 },
      { ...downloads(), downloads: [...downloads().downloads, ...downloads().downloads] },
      { ...downloads(), downloads: [{ ...downloads().downloads[0], resourceRef: "adult:hidden" }] },
      { ...downloads(), downloads: [{ ...downloads().downloads[0], title: "x".repeat(1025) }] },
    ]) {
      const result = await run({
        read: async (path) =>
          path === "/auth/session" ? session() : path.startsWith("/calendar?") ? calendar() : data,
      });
      expect(result.writes[0]?.snapshot).toBeNull();
      expect(result.writes[0]?.reason).toBe("invalid-payload");
    }
  });
  it("rejects stored snapshots for another actor, role, day, expiration or extra secret fields", async () => {
    const result = await run(),
      value = result.writes[0]!.snapshot as Record<string, unknown>;
    expect(readPeriodicSnapshot(value, { ...scope, userId: "other" })).toBeNull();
    expect(readPeriodicSnapshot(value, { ...scope, role: "user" })).toBeNull();
    expect(readPeriodicSnapshot({ ...value, day: "2000-01-01" }, scope)).toBeNull();
    expect(
      readPeriodicSnapshot({ ...value, savedAt: Date.now() - 25 * 3600000 }, scope)
    ).toBeNull();
    expect(readPeriodicSnapshot({ ...value, token: "secret" }, scope)).toBeNull();
  });
  it("requires admitted, unexpired actual sessions on the foreground side too", () => {
    expect(publicOverviewScope(session())).toEqual(scope);
    expect(publicOverviewScope({ ...session(), features: { adult: true } })).toBeNull();
    expect(
      publicOverviewScope({ ...session(), mfaRequired: true, mfaVerifiedAt: "invalid" })
    ).toBeNull();
    expect(publicOverviewScope({ ...session(), mfaEnrollmentRequired: true })).toBeNull();
    expect(publicOverviewScope(null)).toBeNull();
  });
  it("retains the no-intercept and no-replay API fetch policy", () => {
    const source = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");
    expect(source).toMatch(/request.method !== "GET"/);
    expect(source).toMatch(/url.pathname.startsWith\("\/api/);
    expect(source).toContain('method: "GET"');
    expect(source).not.toMatch(/addEventListener\(["']sync["']/);
  });
});
