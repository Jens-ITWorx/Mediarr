import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildSupportBundle } from "./services/supportBundle.js";
import { scanForSecrets } from "./services/secretScan.js";

/**
 * §20 — the Support Bundle is the one document users are ENCOURAGED to hand to a stranger, so the
 * test that matters is adversarial: seed the database with realistic credentials in every shape they
 * actually occur, build the bundle, and assert that none of them survive anywhere in it.
 *
 * The value scanner is tested separately against the false positives that would otherwise make it
 * useless — Mediarr is full of legitimate high-entropy strings, and a scanner that flags infohashes
 * is a scanner someone turns off.
 */

let dbCtx: TestDbContext;
let tmp: string;

// Keep redaction canaries realistic at runtime without committing credential-shaped literals.
const fixture = (...parts: string[]) => parts.join("");

const SECRETS = {
  indexerKey: fixture("abcdefgh", "ijklmnop", "qrstuvwx", "yz012345"),
  clientPassword: "hunter2-the-download-client",
  webhookUrl: fixture(
    "https://hooks.example.test/services/T000/B111/",
    "SUPERSECRET",
    "WEBHOOKPATH"
  ),
  bearer: `Bearer ${fixture("eyJhbGci", "OiJIUzI1", "NiJ9.eyJ", "zdWIiOiI", "xMjM0In0", ".dBjftJe", "Z4CVPmB9", "2K27uhbU", "JU1p1r_w", "W1g")}`,
  credentialUrl: "https://admin:hunter2@downloads.example.test:8080/api",
  queryTokenUrl: `https://indexer.example.test/api?apikey=${fixture("01234567", "89abcdef", "01234567", "89abcdef")}`,
};

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-bundle-"));
  dbCtx = await createSqliteTestDb();
  const db = dbCtx.handle.db;

  await db
    .insertInto("indexers")
    .values({
      id: "ix-1",
      name: "Private Tracker",
      protocol: "torznab",
      url: SECRETS.queryTokenUrl,
      api_key: SECRETS.indexerKey,
      enabled: 1,
      priority: 25,
      categories: JSON.stringify([]),
      definition_id: null,
      settings: JSON.stringify({ apiKey: SECRETS.indexerKey }),
      request_delay_ms: null,
      rate_limit_per_hour: null,
      query_limit_per_day: null,
      grab_limit_per_day: null,
      minimum_seeders: null,
      seed_ratio: null,
      seed_time_minutes: null,
      pack_seed_time_minutes: null,
      proxy: null,
      created_at: nowIso(),
      updated_at: nowIso(),
    } as never)
    .execute();

  await db
    .insertInto("download_clients")
    .values({
      id: "dc-1",
      name: "qBit",
      kind: "qbittorrent",
      enabled: 1,
      priority: 10,
      host: "downloads.example.test",
      port: 8080,
      use_ssl: 0,
      url_base: null,
      username: "admin",
      password: SECRETS.clientPassword,
      api_key: null,
      category: "mediarr",
      settings: JSON.stringify({ password: SECRETS.clientPassword }),
      created_at: nowIso(),
      updated_at: nowIso(),
    } as never)
    .execute();

  await db
    .insertInto("notification_targets")
    .values({
      id: "nt-1",
      kind: "webhook",
      name: "Ops",
      settings: JSON.stringify({ url: SECRETS.webhookUrl }),
      events: JSON.stringify(["*"]),
      enabled: 1,
      created_at: nowIso(),
      updated_at: nowIso(),
      health: "healthy",
      last_success_at: nowIso(),
      last_failure_at: null,
      last_error: null,
      consecutive_failures: 0,
    } as never)
    .execute();

  // An integration whose stored health detail quotes a URL WITH credentials — the realistic way a
  // secret escapes: nobody put it there on purpose, an error message carried it.
  await db
    .insertInto("integrations")
    .values({
      id: "in-1",
      kind: "plex",
      name: "Plex",
      settings: JSON.stringify({
        url: "http://plex.example.test:32400",
        token: "plex-token-value",
      }),
      enabled: 1,
      last_health: JSON.stringify({
        ok: false,
        detail: `request failed: ${SECRETS.credentialUrl}`,
        header: SECRETS.bearer,
      }),
      last_health_at: nowIso(),
      created_at: nowIso(),
      updated_at: nowIso(),
    } as never)
    .execute();
});

afterAll(async () => {
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("support bundle", () => {
  it("contains no seeded credential in any shape", async () => {
    const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: tmp,
      MEDIARR_LOG_LEVEL: "error",
    });
    const bundle = await buildSupportBundle(dbCtx.handle.db, config);
    const text = JSON.stringify(bundle);

    for (const [name, secret] of Object.entries(SECRETS)) {
      expect(text, `bundle leaked ${name}`).not.toContain(secret);
    }
    // and the distinctive fragments, in case a value was reshaped rather than removed
    for (const fragment of ["SUPERSECRETWEBHOOKPATH", "hunter2", "plex-token-value"]) {
      expect(text, `bundle leaked ${fragment}`).not.toContain(fragment);
    }
  });

  it("reports what the value scan had to remove instead of hiding it", async () => {
    const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: tmp,
      MEDIARR_LOG_LEVEL: "error",
    });
    const bundle = (await buildSupportBundle(dbCtx.handle.db, config)) as {
      redactionReport: { findings: { path: string; rule: string }[] };
    };
    // The seeded integration health carries a credentialed URL: the scan must have caught it, and
    // the bundle must SAY so — a silent catch hides the underlying leak from whoever reads this.
    const rules = bundle.redactionReport.findings.map((f) => f.rule);
    expect(rules).toContain("url-with-credentials");
  });

  it("still answers the questions a bug report is about", async () => {
    const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: tmp,
      MEDIARR_LOG_LEVEL: "error",
    });
    const bundle = (await buildSupportBundle(dbCtx.handle.db, config)) as Record<string, unknown>;
    // Redaction is not an excuse to ship an empty document.
    expect(bundle.app).toBeTruthy();
    expect(bundle.library).toBeTruthy();
    expect(bundle.notifications).toBeTruthy();
    expect(bundle.security).toBeTruthy();
    expect(bundle.operations).toBeTruthy();
    expect((bundle.indexers as unknown[]).length).toBe(1);
    expect((bundle.downloadClients as unknown[]).length).toBe(1);
  });
});

describe("secret value scan", () => {
  const flagged = (v: unknown): string[] => scanForSecrets(v).findings.map((f) => f.rule);

  it("catches credentials that no key name would have caught", () => {
    expect(flagged({ detail: "https://user:pw@host.test/x" })).toContain("url-with-credentials");
    expect(
      flagged({ detail: `https://x.test/api?apikey=${fixture("01234567", "89abcdef", "0123")}` })
    ).toContain("url-with-secret-query");
    expect(flagged({ note: "ey" + "J0eXAiOiJKV1Qi.eyJzdWIiOiIxIn0.abcd" })).toContain("jwt");
    expect(flagged({ note: "ghp_0123456789abcdefghijABCDEFGHIJ" })).toContain(
      "vendor-token-prefix"
    );
    expect(flagged({ note: "-----BEGIN RSA PRIVATE KEY-----\nMIIE" })).toContain(
      "private-key-block"
    );
    expect(flagged({ note: "enc:v1:abcdef" })).toContain("sealed-secret-envelope");
  });

  it("does not flag the high-entropy strings this product legitimately carries", () => {
    // A scanner that cries wolf on infohashes and ids is a scanner that gets disabled.
    expect(
      flagged({
        infoHash: "c9e15763f722f23e98a29decdfae341b98d53056",
        sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        id: "3f2504e0-4f89-11d3-9a0c-0305e82c3301",
        path: "/data/media/Show (2019)/Season 01/Show - S01E01.mkv",
        url: "https://tracker.example.test/announce",
        when: "2026-08-30T00:00:00.000Z",
      })
    ).toEqual([]);
  });

  it("flags by key name even when the value looks harmless", () => {
    expect(flagged({ password: "letmein" })).toContain("secret-key-name");
    expect(flagged({ apiKey: "short" })).toContain("secret-key-name");
  });

  it("reports the path so a leak can actually be found and fixed", () => {
    const { findings } = scanForSecrets({
      integrations: [{ lastHealth: { detail: "https://u:p@h.test/" } }],
    });
    expect(findings[0]?.path).toBe("integrations.0.lastHealth.detail");
  });

  it("redacts in place without destroying the surrounding document", () => {
    const { value } = scanForSecrets(
      { keep: "visible", nested: { secretUrl: "https://u:p@h.test/" } },
      { redact: true }
    );
    expect(value).toEqual({ keep: "visible", nested: { secretUrl: "[redacted]" } });
  });
});
