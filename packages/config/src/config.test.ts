import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { ConfigError, loadConfig, resolveSecretFiles, Secret } from "./index.js";

const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-config-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("Secret", () => {
  it("never leaks through serialization paths", () => {
    const s = new Secret("hunter2-hunter2-hunter2-hunter2!");
    expect(`${s}`).toBe("[REDACTED]");
    expect(JSON.stringify({ s })).toBe('{"s":"[REDACTED]"}');
    expect(inspect(s)).toBe("[REDACTED]");
    expect(s.reveal()).toBe("hunter2-hunter2-hunter2-hunter2!");
  });
});

describe("loadConfig", () => {
  const base = { MEDIARR_DATA_DIR: tmp, MEDIARR_ENV: "test" as const };
  it("defaults orphan download recycling to denied and accepts only an exact registered-root subset", () => {
    expect(loadConfig(base).orphanRecycleDownloadRoots).toEqual([]);
    const roots = [path.join(tmp, "incoming"), path.join(tmp, "other-downloads")];
    expect(loadConfig({ ...base, MEDIARR_DOWNLOAD_ROOTS_JSON: JSON.stringify(roots),
      MEDIARR_ORPHAN_RECYCLE_DOWNLOAD_ROOTS_JSON: JSON.stringify([roots[0]])
    }).orphanRecycleDownloadRoots).toEqual([roots[0]]);
  });

  it.each(["not-json", "null", "{}", '["relative"]',
    JSON.stringify([path.join(tmp, "unregistered")]),
    JSON.stringify([path.join(tmp, "incoming", "nested")]),
    JSON.stringify([path.join(tmp, "incoming"), path.join(tmp, "incoming")]),
  ])("rejects orphan recycle roots outside the exact registered set %#", (value) => {
    expect(() => loadConfig({ ...base,
      MEDIARR_DOWNLOAD_ROOTS_JSON: JSON.stringify([path.join(tmp, "incoming")]),
      MEDIARR_ORPHAN_RECYCLE_DOWNLOAD_ROOTS_JSON: value,
    })).toThrow(ConfigError);
  });
  it("defaults deployment download roots to empty and accepts explicit container directory paths", () => {
    expect(loadConfig(base).downloadRoots).toEqual([]);
    const roots = [path.join(tmp, "incoming"), path.join(tmp, "books-downloads")];
    expect(
      loadConfig({ ...base, MEDIARR_DOWNLOAD_ROOTS_JSON: JSON.stringify(roots) }).downloadRoots
    ).toEqual(roots);
  });

  it.each([
    "not-json",
    "null",
    "{}",
    '["relative"]',
    '[""]',
    '["../outside"]',
    JSON.stringify([path.parse(tmp).root]),
    JSON.stringify([path.join(tmp, "incoming"), path.join(tmp, "incoming")]),
    JSON.stringify([path.join(tmp, "incoming"), path.join(tmp, "incoming", "nested")]),
    JSON.stringify([path.join(tmp, "incoming", "nested"), path.join(tmp, "incoming")]),
    JSON.stringify([path.join(tmp, "incoming") + "\u0000hidden"]),
    JSON.stringify([path.join(tmp, "incoming") + "\nextra"]),
    JSON.stringify([path.join(tmp, "incoming") + path.sep + ".." + path.sep + "outside"]),
    JSON.stringify([path.join(tmp, "incoming") + path.sep]),
    JSON.stringify([tmp + path.sep + path.sep + "incoming"]),
    JSON.stringify(Array.from({ length: 17 }, (_, i) => path.join(tmp, `root-${i}`))),
    JSON.stringify([path.join(tmp, "x".repeat(4097))]),
  ])("rejects unsafe or ambiguous deployment download-root JSON %#", (value) => {
    expect(() => loadConfig({ ...base, MEDIARR_DOWNLOAD_ROOTS_JSON: value })).toThrow(ConfigError);
  });

  it("loads optional domain roots and an explicit read-only mount policy", () => {
    const domains = {
      MOVIE: "movie",
      SERIES: "series",
      MUSIC: "music",
      BOOK: "book",
      AUDIOBOOK: "audiobook",
      COMIC: "comic",
      PODCAST: "podcast",
      PERIODICAL: "periodical",
      CREATOR: "creator",
      GAME: "rom",
    };
    const configured = Object.fromEntries(
      Object.entries(domains).map(([env, domain]) => [
        `MEDIARR_${env}_ROOT`,
        path.join(tmp, domain),
      ])
    );
    const result = loadConfig({ ...base, ...configured, MEDIARR_MEDIA_ROOTS_READ_ONLY: "1" });
    expect(result.mediaRoots).toEqual(
      Object.fromEntries(Object.values(domains).map((domain) => [domain, path.join(tmp, domain)]))
    );
    expect(result.mediaRootsReadOnly).toBe(true);
    expect(loadConfig(base).mediaRoots).toEqual({});
    expect(loadConfig(base).mediaRootsReadOnly).toBe(false);
    expect(() => loadConfig({ ...base, MEDIARR_MEDIA_ROOTS_READ_ONLY: "yes" })).toThrow();
  });

  it.each(["replace-with-a-new-random-value-of-at-least-32-characters", " ".repeat(32), "short".padEnd(32)])(
    "refuses an unchanged example or whitespace-padded short bootstrap token %#",
    (token) => {
      expect(() => loadConfig({ ...base, MEDIARR_BOOTSTRAP_TOKEN: token })).toThrow(ConfigError);
    }
  );

  it("accepts an empty bootstrap token after setup while rejecting short configured tokens", () => {
    expect(loadConfig({ ...base, MEDIARR_BOOTSTRAP_TOKEN: "" }).bootstrapToken).toBeNull();
    expect(() => loadConfig({ ...base, MEDIARR_BOOTSTRAP_TOKEN: "too-short" })).toThrow();
    const token = "test-bootstrap-token-at-least-32-characters";
    expect(loadConfig({ ...base, MEDIARR_BOOTSTRAP_TOKEN: token }).bootstrapToken?.reveal()).toBe(
      token
    );
  });

  it("applies defaults with sqlite under the data dir", () => {
    const cfg = loadConfig({ ...base });
    expect(cfg.port).toBe(9494);
    expect(cfg.database.driver).toBe("sqlite");
    expect(cfg.oidc).toBeNull();
    if (cfg.database.driver === "sqlite") {
      expect(cfg.database.sqlitePath).toBe(path.join(path.resolve(tmp), "mediarr.db"));
    }
  });

  it("requires a URL for postgres and wraps it as a Secret", () => {
    expect(() => loadConfig({ ...base, MEDIARR_DB_DRIVER: "postgres" })).toThrow(ConfigError);
    const cfg = loadConfig({
      ...base,
      MEDIARR_DB_DRIVER: "postgres",
      MEDIARR_DB_POSTGRES_URL: "postgres://u:pw@localhost/mediarr",
    });
    if (cfg.database.driver === "postgres") {
      expect(JSON.stringify(cfg.database.url)).toBe('"[REDACTED]"');
      expect(cfg.database.url.reveal()).toContain("pw");
    }
  });

  it("rejects invalid values with a named error", () => {
    expect(() => loadConfig({ ...base, MEDIARR_PORT: "99999" })).toThrow(ConfigError);
  });

  it("persists a generated secret key across loads", () => {
    const a = loadConfig({ ...base }).secretKey.reveal();
    const b = loadConfig({ ...base }).secretKey.reveal();
    expect(a).toBe(b);
    expect(a.length).toBeGreaterThanOrEqual(32);
  });

  it("parses private-host exceptions", () => {
    const cfg = loadConfig({
      ...base,
      MEDIARR_ALLOW_PRIVATE_HOSTS: "qbittorrent.lan, 192.168.1.10",
    });
    expect(cfg.allowPrivateHosts).toEqual(["qbittorrent.lan", "192.168.1.10"]);
  });

  it("accepts one canonical WebAuthn origin and rejects unsafe or path-bearing public URLs", () => {
    expect(
      loadConfig({ ...base, MEDIARR_PUBLIC_URL: "https://media.example:9443" }).publicUrl
    ).toBe("https://media.example:9443");
    expect(loadConfig({ ...base, MEDIARR_PUBLIC_URL: "http://localhost:9494" }).publicUrl).toBe(
      "http://localhost:9494"
    );
    expect(loadConfig({ ...base, MEDIARR_PUBLIC_URL: "" }).publicUrl).toBeNull();
    expect(() => loadConfig({ ...base, MEDIARR_PUBLIC_URL: "http://media.example" })).toThrow(
      ConfigError
    );
    expect(() => loadConfig({ ...base, MEDIARR_PUBLIC_URL: "https://media.example/app" })).toThrow(
      ConfigError
    );
    expect(() => loadConfig({ ...base, MEDIARR_PUBLIC_URL: "https://192.168.1.10" })).toThrow(
      /hostname, not an IP address/
    );
  });

  it("enables OIDC only from a complete HTTPS configuration and keeps its client secret wrapped", () => {
    const cfg = loadConfig({
      ...base,
      MEDIARR_PUBLIC_URL: "https://media.example",
      MEDIARR_OIDC_ISSUER_URL: "https://id.example/realms/media",
      MEDIARR_OIDC_CLIENT_ID: "mediarr",
      MEDIARR_OIDC_CLIENT_SECRET: "super-secret-client-value",
      MEDIARR_OIDC_DISPLAY_NAME: "Company SSO",
      MEDIARR_OIDC_SCOPES: "openid profile email groups",
      MEDIARR_OIDC_TRUSTED_AMR: "mfa, otp",
      MEDIARR_OIDC_TRUSTED_ACR: "urn:example:loa:2",
    });
    expect(cfg.oidc).not.toBeNull();
    expect(cfg.oidc?.issuerUrl).toBe("https://id.example/realms/media");
    expect(cfg.oidc?.displayName).toBe("Company SSO");
    expect(cfg.oidc?.scopes).toEqual(["openid", "profile", "email", "groups"]);
    expect(cfg.oidc?.trustedAmr).toEqual(["mfa", "otp"]);
    expect(cfg.oidc?.trustedAcr).toEqual(["urn:example:loa:2"]);
    expect(JSON.stringify(cfg.oidc?.clientSecret)).toBe('"[REDACTED]"');
  });

  it("preserves the issuer identifier verbatim — URL normalization must not break exact iss matching", () => {
    // OIDC requires byte-exact issuer comparison. new URL("https://accounts.google.com").toString()
    // would append a trailing slash and make every discovery/iss check fail for origin-root issuers.
    const cfg = loadConfig({
      ...base,
      MEDIARR_PUBLIC_URL: "https://media.example",
      MEDIARR_OIDC_ISSUER_URL: "https://accounts.google.com",
      MEDIARR_OIDC_CLIENT_ID: "mediarr",
    });
    expect(cfg.oidc?.issuerUrl).toBe("https://accounts.google.com");
    const withSlash = loadConfig({
      ...base,
      MEDIARR_PUBLIC_URL: "https://media.example",
      MEDIARR_OIDC_ISSUER_URL: "https://auth.example/application/o/mediarr/",
      MEDIARR_OIDC_CLIENT_ID: "mediarr",
    });
    expect(withSlash.oidc?.issuerUrl).toBe("https://auth.example/application/o/mediarr/");
  });

  it("fails closed for partial, insecure, pathless-origin or non-openid OIDC configuration", () => {
    expect(() =>
      loadConfig({
        ...base,
        MEDIARR_PUBLIC_URL: "https://media.example",
        MEDIARR_OIDC_ISSUER_URL: "https://id.example",
      })
    ).toThrow(/requires both/);
    expect(() =>
      loadConfig({
        ...base,
        MEDIARR_OIDC_ISSUER_URL: "https://id.example",
        MEDIARR_OIDC_CLIENT_ID: "mediarr",
      })
    ).toThrow(/MEDIARR_PUBLIC_URL/);
    expect(() =>
      loadConfig({
        ...base,
        MEDIARR_PUBLIC_URL: "https://media.example",
        MEDIARR_OIDC_ISSUER_URL: "http://id.example",
        MEDIARR_OIDC_CLIENT_ID: "mediarr",
      })
    ).toThrow(/must use HTTPS/);
    expect(() =>
      loadConfig({
        ...base,
        MEDIARR_PUBLIC_URL: "https://media.example",
        MEDIARR_OIDC_ISSUER_URL: "https://id.example",
        MEDIARR_OIDC_CLIENT_ID: "mediarr",
        MEDIARR_OIDC_SCOPES: "profile email",
      })
    ).toThrow(/openid/);
  });
});

describe("file-backed secrets (*_FILE / Docker secrets)", () => {
  const secretFile = (name: string, content: string) => {
    const file = path.join(tmp, name);
    writeFileSync(file, content);
    return file;
  };
  const base = { MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp } as NodeJS.ProcessEnv;

  it("reads a secret from an absolute file and strips one trailing newline", () => {
    const key = "k".repeat(48);
    const config = loadConfig({
      ...base,
      MEDIARR_SECRET_KEY_FILE: secretFile("secret-key", `${key}\n`),
    });
    expect(config.secretKey.reveal()).toBe(key);
    expect(
      resolveSecretFiles({ MEDIARR_BOOTSTRAP_TOKEN_FILE: secretFile("crlf", "tok-123\r\n") })
    ).toEqual({ MEDIARR_BOOTSTRAP_TOKEN: "tok-123" });
  });

  it("refuses ambiguous, relative, unreadable, empty or multi-line secret files", () => {
    const file = secretFile("ambiguous", "x".repeat(40));
    expect(() =>
      resolveSecretFiles({ MEDIARR_SECRET_KEY: "y".repeat(40), MEDIARR_SECRET_KEY_FILE: file })
    ).toThrow(/either MEDIARR_SECRET_KEY or MEDIARR_SECRET_KEY_FILE/);
    expect(() => resolveSecretFiles({ MEDIARR_SECRET_KEY_FILE: "relative/key" })).toThrow(
      /absolute/
    );
    expect(() =>
      resolveSecretFiles({ MEDIARR_SECRET_KEY_FILE: path.join(tmp, "does-not-exist") })
    ).toThrow(/could not be read/);
    for (const content of ["", "\n", "a\nb"])
      expect(() =>
        resolveSecretFiles({ MEDIARR_OIDC_CLIENT_SECRET_FILE: secretFile("bad", content) })
      ).toThrow(/one non-empty line/);
  });

  it("never echoes secret file contents in errors", () => {
    const marker = "very-secret-marker-value";
    try {
      resolveSecretFiles({ MEDIARR_DB_POSTGRES_URL_FILE: secretFile("multi", `${marker}\nmore`) });
      throw new Error("expected refusal");
    } catch (error) {
      expect(String(error)).not.toContain(marker);
    }
  });

  it("leaves unrelated and non-secret variables untouched", () => {
    expect(resolveSecretFiles({ MEDIARR_PORT_FILE: "/etc/passwd", MEDIARR_PORT: "9494" })).toEqual({
      MEDIARR_PORT_FILE: "/etc/passwd",
      MEDIARR_PORT: "9494",
    });
  });
});

describe("encrypted offsite backup target", () => {
  const base = { MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp } as NodeJS.ProcessEnv;
  const full = {
    ...base,
    MEDIARR_OFFSITE_S3_ENDPOINT: "https://s3.example.test",
    MEDIARR_OFFSITE_S3_BUCKET: "mediarr-backups",
    MEDIARR_OFFSITE_S3_ACCESS_KEY_ID: "AKIDEXAMPLE",
    MEDIARR_OFFSITE_S3_SECRET_ACCESS_KEY: "s3-secret-value",
    MEDIARR_OFFSITE_PASSPHRASE: "a long offsite passphrase",
  } as NodeJS.ProcessEnv;

  it("is off by default and fully parsed when every field is set", () => {
    expect(loadConfig(base).offsiteBackup).toBeNull();
    const offsite = loadConfig(full).offsiteBackup!;
    expect(offsite).toMatchObject({
      endpoint: "https://s3.example.test",
      bucket: "mediarr-backups",
      region: "us-east-1",
      prefix: "mediarr/",
      addressing: "path",
      accessKeyId: "AKIDEXAMPLE",
    });
    expect(offsite.secretAccessKey).toBeInstanceOf(Secret);
    expect(JSON.stringify(offsite)).not.toContain("s3-secret-value");
    expect(JSON.stringify(offsite)).not.toContain("offsite passphrase");
  });

  it("refuses partial, plain-HTTP, path-bearing or weak configuration", () => {
    expect(() => loadConfig({ ...base, MEDIARR_OFFSITE_S3_BUCKET: "mediarr-backups" })).toThrow(
      /partially configured.*MEDIARR_OFFSITE_S3_ENDPOINT/
    );
    expect(() =>
      loadConfig({ ...full, MEDIARR_OFFSITE_S3_ENDPOINT: "http://minio.lan:9000" })
    ).toThrow(/must use HTTPS/);
    expect(
      loadConfig({
        ...full,
        MEDIARR_OFFSITE_S3_ENDPOINT: "http://minio.lan:9000",
        MEDIARR_OFFSITE_S3_ALLOW_HTTP: "1",
      }).offsiteBackup?.endpoint
    ).toBe("http://minio.lan:9000");
    expect(() =>
      loadConfig({ ...full, MEDIARR_OFFSITE_S3_ENDPOINT: "https://s3.example.test/bucket" })
    ).toThrow(/only scheme, host/);
    expect(() =>
      loadConfig({
        ...full,
        MEDIARR_OFFSITE_S3_BUCKET: "my.dotted.bucket",
        MEDIARR_OFFSITE_S3_ADDRESSING: "virtual",
      })
    ).toThrow(/virtual-host addressing/);
    expect(() => loadConfig({ ...full, MEDIARR_OFFSITE_PASSPHRASE: "short" })).toThrow(
      /at least 16/
    );
    expect(() => loadConfig({ ...full, MEDIARR_OFFSITE_S3_PREFIX: "../escape/" })).toThrow(
      /slash-terminated/
    );
  });

  it("reads the S3 secret and passphrase from Docker secret files", () => {
    const secretPath = path.join(tmp, "offsite-secret");
    const passphrasePath = path.join(tmp, "offsite-passphrase");
    writeFileSync(secretPath, "file-s3-secret\n");
    writeFileSync(passphrasePath, "file based offsite passphrase\n");
    const {
      MEDIARR_OFFSITE_S3_SECRET_ACCESS_KEY: _s,
      MEDIARR_OFFSITE_PASSPHRASE: _p,
      ...rest
    } = full;
    const offsite = loadConfig({
      ...rest,
      MEDIARR_OFFSITE_S3_SECRET_ACCESS_KEY_FILE: secretPath,
      MEDIARR_OFFSITE_PASSPHRASE_FILE: passphrasePath,
    }).offsiteBackup!;
    expect(offsite.secretAccessKey.reveal()).toBe("file-s3-secret");
    expect(offsite.passphrase.reveal()).toBe("file based offsite passphrase");
  });
});
