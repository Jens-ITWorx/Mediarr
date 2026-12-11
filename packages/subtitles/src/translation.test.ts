import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import {
  LibreTranslateAdapter,
  MAX_TRANSLATION_SEGMENTS_PER_REQUEST,
  translateSubtitleDocument,
  type SubtitleTranslationProvider,
} from "./translation.js";

let server: Server;
let baseUrl: string;
let translationBodies: Record<string, unknown>[];
let translatedText: unknown = ["Hallo", "Wereld"];
let redirectLocation: string | null;

async function bodyOf(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function adapter(): LibreTranslateAdapter {
  return new LibreTranslateAdapter(
    new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 }),
    { baseUrl, apiKey: "provider-secret" }
  );
}

beforeEach(async () => {
  translationBodies = [];
  translatedText = ["Hallo", "Wereld"];
  redirectLocation = null;
  server = createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/api/languages") {
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify([
          { code: "en", name: "English" },
          { code: "nl", name: "Dutch" },
        ])
      );
      return;
    }
    if (request.method === "POST" && request.url === "/api/translate") {
      translationBodies.push(JSON.parse(await bodyOf(request)) as Record<string, unknown>);
      if (redirectLocation) {
        response.writeHead(307, { location: redirectLocation }).end();
        return;
      }
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ translatedText }));
      return;
    }
    response.writeHead(404, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("LibreTranslate adapter", () => {
  it("uses the documented language and JSON translation endpoints without exposing the key", async () => {
    translatedText = ["Mediarr vertaalverbinding gecontroleerd."];
    const probe = await adapter().probe();
    expect(probe).toMatchObject({ sourceLanguage: "en", targetLanguage: "nl" });
    expect(probe.languages).toHaveLength(2);
    expect(translationBodies).toHaveLength(1);
    expect(translationBodies[0]).toMatchObject({
      q: ["Mediarr translation connection check."],
      source: "en",
      target: "nl",
      format: "html",
      api_key: "provider-secret",
    });
  });

  it("normalizes regional language tags and requires an output for each input segment", async () => {
    await expect(
      adapter().translateSegments(["Hello", "World"], "en-US", "nl-BE")
    ).resolves.toEqual(["Hallo", "Wereld"]);
    expect(translationBodies[0]).toMatchObject({
      q: ["Hello", "World"],
      source: "en",
      target: "nl",
    });

    translatedText = ["only-one"];
    await expect(adapter().translateSegments(["Hello", "World"], "en", "nl")).rejects.toThrow(
      /incomplete/i
    );
  });

  it("rejects a translation redirect before another origin receives its credential body", async () => {
    let redirectedTarget: Server | undefined;
    let redirectedBody: Record<string, unknown> | undefined;
    try {
      redirectedTarget = createServer(async (request, response) => {
        redirectedBody = JSON.parse(await bodyOf(request)) as Record<string, unknown>;
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ translatedText: ["Hallo"] }));
      });
      await new Promise<void>((resolve) => redirectedTarget!.listen(0, "127.0.0.1", resolve));
      redirectLocation = `http://127.0.0.1:${(redirectedTarget.address() as AddressInfo).port}/capture`;

      await expect(adapter().translateSegments(["Hello"], "en", "nl")).rejects.toThrow(
        /redirect was rejected/i
      );
      expect(translationBodies).toHaveLength(1);
      expect(redirectedBody).toBeUndefined();
    } finally {
      if (redirectedTarget)
        await new Promise<void>((resolve) => redirectedTarget!.close(() => resolve()));
    }
  });
});

function translatingProvider(calls: string[][]): SubtitleTranslationProvider {
  return {
    key: "fixture",
    languages: async () => [
      { code: "en", name: "English" },
      { code: "nl", name: "Dutch" },
    ],
    translateSegments: async (segments) => {
      calls.push(segments);
      return segments.map((segment) => `NL:${segment}`);
    },
    probe: async () => ({
      languages: [
        { code: "en", name: "English" },
        { code: "nl", name: "Dutch" },
      ],
      sourceLanguage: "en",
      targetLanguage: "nl",
    }),
  };
}

describe("subtitle document translation", () => {
  it("decodes HTML entities once while retaining inline markup and cue structure", async () => {
    const provider = {
      ...translatingProvider([]),
      translateSegments: async () => [
        "&lt;i&gt;A &amp; B&#39;s &quot;C&quot;&lt;/i&gt; &amp;lt;tag&amp;gt;",
      ],
    };
    const result = await translateSubtitleDocument(
      "1\n00:00:01,000 --> 00:00:02,000\nHello\n",
      "en",
      "nl",
      "srt",
      provider
    );
    expect(result).toContain('<i>A & B\'s "C"</i> &lt;tag&gt;');
    expect(result).toContain("00:00:01,000 --> 00:00:02,000");
  });
  it("translates only cue text while preserving SRT/VTT structure and metadata verbatim", async () => {
    const calls: string[][] = [];
    const source = [
      "WEBVTT",
      "",
      "NOTE a note that must not leave Mediarr",
      "metadata stays local",
      "",
      "first-cue",
      "00:00:01.000 --> 00:00:03.000 align:start",
      "  <i>Hello</i>  ",
      "second line",
      "",
      "2",
      "00:00:04.000 --> 00:00:06.000",
      "World",
      "",
    ].join("\r\n");

    const translated = await translateSubtitleDocument(
      source,
      "en",
      "nl",
      "vtt",
      translatingProvider(calls)
    );

    expect(calls).toEqual([["<i>Hello</i>", "second line", "World"]]);
    expect(translated).toContain("NOTE a note that must not leave Mediarr\r\nmetadata stays local");
    expect(translated).toContain("00:00:01.000 --> 00:00:03.000 align:start");
    expect(translated).toContain("  NL:<i>Hello</i>  \r\nNL:second line");
    expect(translated).toContain("2\r\n00:00:04.000 --> 00:00:06.000\r\nNL:World");
    expect(translated).not.toContain("NL:00:00");
  });

  it("chunks a long subtitle predictably and fails closed before asking a provider to translate an invalid format", async () => {
    const calls: string[][] = [];
    const cues = Array.from({ length: MAX_TRANSLATION_SEGMENTS_PER_REQUEST + 1 }, (_, index) =>
      [
        String(index + 1),
        `00:00:${String(index).padStart(2, "0")},000 --> 00:01:${String(index).padStart(2, "0")},000`,
        `Line ${index + 1}`,
      ].join("\n")
    ).join("\n\n");
    const provider = translatingProvider(calls);
    const translated = await translateSubtitleDocument(cues, "en", "nl", "srt", provider);
    expect(calls.map((batch) => batch.length)).toEqual([MAX_TRANSLATION_SEGMENTS_PER_REQUEST, 1]);
    expect(translated).toContain("NL:Line 41");
    await expect(translateSubtitleDocument(cues, "en", "nl", "ass", provider)).rejects.toThrow(
      /SRT and WebVTT/i
    );
    await expect(translateSubtitleDocument("no cues", "en", "nl", "srt", provider)).rejects.toThrow(
      /No translatable/i
    );
  });
});
