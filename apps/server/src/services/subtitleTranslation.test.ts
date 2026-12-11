import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TestDbContext } from "@mediarr/database/testing";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { SafeHttpClient } from "@mediarr/networking";
import { SubtitleTranslationService } from "./subtitleTranslation.js";

let ctx: TestDbContext;
let service: SubtitleTranslationService;

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  service = new SubtitleTranslationService(
    ctx.handle.db,
    new SafeHttpClient({ allowPrivateHosts: [], retries: 0 })
  );
});

afterEach(async () => {
  await ctx.cleanup();
});

describe("SubtitleTranslationService", () => {
  it("preserves protected endpoint settings across a state-only update and records recoverable health", async () => {
    const id = await service.create({
      name: "Fixture LibreTranslate",
      baseUrl: "https://translate.example.test/api",
      apiKey: "provider-secret",
      enabled: true,
      priority: 0,
    });

    await service.update(id, { enabled: false, priority: 12 });
    let provider = await service.find(id);
    expect(provider).toMatchObject({
      enabled: false,
      priority: 12,
      credentialPresent: true,
      settings: { baseUrl: "https://translate.example.test/api", apiKey: "•••" },
    });

    await expect(
      service.translateDocument(id, "1\n00:00:01,000 --> 00:00:02,000\nHello\n", "en", "nl", "srt")
    ).rejects.toThrow(/disabled/i);
    provider = await service.find(id);
    expect(provider).toMatchObject({ health: null, consecutiveFailures: 0 });

    await service.update(id, { apiKey: "" });
    provider = await service.find(id);
    expect(provider).toMatchObject({
      credentialPresent: false,
      settings: { baseUrl: "https://translate.example.test/api" },
    });

    await service.update(id, { enabled: true });
    await expect(service.translateDocument(id, "No cue timing", "en", "nl", "srt")).rejects.toThrow(
      /No translatable/i
    );
    provider = await service.find(id);
    expect(provider).toMatchObject({ health: null, consecutiveFailures: 0 });

    const queuedConfigurationVersion = provider!.configRevision;
    await service.update(id, { priority: 13 });
    await expect(
      service.translateDocument(
        id,
        "1\n00:00:01,000 --> 00:00:02,000\nHello\n",
        "en",
        "nl",
        "srt",
        undefined,
        queuedConfigurationVersion
      )
    ).rejects.toThrow(/changed after this job was queued/i);
    provider = await service.find(id);
    expect(provider).toMatchObject({ health: null, consecutiveFailures: 0 });

    await service.recordTranslationFailure(id, new Error("fixture provider failed"));
    await service.recordTranslationFailure(id, new Error("fixture provider failed"));
    provider = await service.find(id);
    expect(provider).toMatchObject({
      consecutiveFailures: 2,
      lastError: "fixture provider failed",
      health: { ok: false },
    });

    await service.recordTranslationSuccess(id, "en", "nl");
    provider = await service.find(id);
    expect(provider).toMatchObject({
      consecutiveFailures: 0,
      lastError: null,
      health: { ok: true, sourceLanguage: "en", targetLanguage: "nl" },
    });
  });

  it("rejects invalid direct configuration input before it is stored", async () => {
    await expect(
      service.create({
        name: "Invalid priority",
        baseUrl: "https://translate.example.test",
        enabled: true,
        priority: 1.5,
      })
    ).rejects.toThrow(/priority/i);
  });
});
