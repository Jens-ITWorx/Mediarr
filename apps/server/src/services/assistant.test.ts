import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import Anthropic from "@anthropic-ai/sdk";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { SafeHttpClient } from "@mediarr/networking";
import {
  askAssistant,
  readAssistantSettings,
  safeFetch,
  writeAssistantSettings,
} from "./assistant.js";

/** Master TODO 360 — the optional, read-only assistant: off by default, key sealed, no tools. */
let ctx: TestDbContext;
let server: Server;
let base: string;
const requests: { body: Record<string, unknown>; headers: Record<string, unknown> }[] = [];
let reply: { status: number; body: unknown } = { status: 200, body: {} };

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  requests.length = 0;
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString()));
    req.on("end", () => {
      requests.push({
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
        headers: req.headers,
      });
      res
        .writeHead(reply.status, { "content-type": "application/json" })
        .end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await ctx.cleanup();
});

const allow = async () => undefined;
const message = (text: string, stop = "end_turn") => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-opus-5-5",
  content: [{ type: "text", text }],
  stop_reason: stop,
  stop_sequence: null,
  usage: { input_tokens: 10, output_tokens: 5 },
});

it("stays off until enabled with a key, and never returns the key", async () => {
  const db = ctx.handle.db;
  expect(await readAssistantSettings(db, undefined)).toMatchObject({
    enabled: false,
    keyPresent: false,
  });
  await expect(writeAssistantSettings(db, undefined, { enabled: true }, allow)).rejects.toThrow(
    /API key/
  );
  const saved = await writeAssistantSettings(
    db,
    undefined,
    { enabled: true, apiKey: "sk-test-1" },
    allow
  );
  expect(saved).toEqual({ enabled: true, keyPresent: true, model: "claude-opus-5-5" });
  expect(JSON.stringify(saved)).not.toContain("sk-test-1");
  // saving without a key keeps it; disabling with an empty key clears it
  expect(await writeAssistantSettings(db, undefined, { enabled: true }, allow)).toMatchObject({
    keyPresent: true,
  });
  expect(
    await writeAssistantSettings(db, undefined, { enabled: false, apiKey: "" }, allow)
  ).toMatchObject({
    enabled: false,
    keyPresent: false,
  });
  await expect(
    askAssistant({
      db,
      cipher: undefined,
      http: new SafeHttpClient({ allowPrivateHosts: [] }),
      question: "why?",
      evidence: {},
    })
  ).rejects.toThrow(/not enabled/);
});

it("asks Claude through the SafeHttpClient with evidence, no tools and fallbacks on", async () => {
  const db = ctx.handle.db;
  await writeAssistantSettings(db, undefined, { enabled: true, apiKey: "sk-test-2" }, allow);
  reply = { status: 200, body: message("The indexer is unreachable; retest it under Indexers.") };
  const http = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 });
  const client = new Anthropic({
    apiKey: "sk-test-2",
    baseURL: base,
    fetch: safeFetch(http),
    maxRetries: 0,
  });
  const answer = await askAssistant({
    db,
    cipher: undefined,
    http,
    question: "Why are searches failing?",
    evidence: { health: [{ problem: "Indexer X is unreachable" }] },
    client,
  });
  expect(answer).toMatchObject({
    draft: true,
    answer: "The indexer is unreachable; retest it under Indexers.",
    evidence: ["health"],
  });
  const sent = requests[0]!;
  expect(sent.headers.authorization).toBe("Bearer sk-test-2");
  expect(String(sent.headers["anthropic-beta"])).toContain("server-side-fallback-2026-07-01");
  expect(sent.body).toMatchObject({ model: "claude-opus-5-5", fallbacks: "default" });
  expect(sent.body.tools).toBeUndefined();
  expect(JSON.stringify(sent.body.messages)).toContain("Indexer X is unreachable");

  reply = { status: 200, body: message("", "refusal") };
  expect(
    (await askAssistant({ db, cipher: undefined, http, question: "q?", evidence: {}, client }))
      .answer
  ).toMatch(/declined/);

  reply = {
    status: 401,
    body: { type: "error", error: { type: "authentication_error", message: "bad" } },
  };
  await expect(
    askAssistant({ db, cipher: undefined, http, question: "q?", evidence: {}, client })
  ).rejects.toThrow(/rejected the API key/);
});
