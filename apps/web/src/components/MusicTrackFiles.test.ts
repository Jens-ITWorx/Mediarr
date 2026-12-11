import { readFileSync } from "node:fs";
import { runInNewContext } from "../i18n/test-context.js";
import ts from "typescript";
import { expect, it } from "vitest";

const source = ts.createSourceFile(
  "MusicTrackFiles.tsx",
  readFileSync(new URL("./MusicTrackFiles.tsx", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
const functions = new Map<string, string>();
let disconnect = "";
function visit(node: ts.Node) {
  if (
    ts.isFunctionDeclaration(node) &&
    node.name &&
    ["resultCurrent", "stillCurrent", "analyze", "titleCopy", "retire"].includes(node.name.text)
  )
    functions.set(node.name.text, node.getText(source));
  if (
    ts.isCallExpression(node) &&
    node.expression.getText(source) === "onlineManager.subscribe" &&
    ts.isArrowFunction(node.arguments[0]!) &&
    node.arguments[0]!.getText(source).includes("connectivityGeneration")
  )
    disconnect = node.arguments[0]!.getText(source);
  ts.forEachChild(node, visit);
}
visit(source);

type Operation = "analysis" | "preview" | "copy" | "recover" | "retirement-preview" | "retire";
type Phase = "start" | "session" | "files" | "preview" | "post" | "none";
function harness(operation: Operation, phase: Phase, drift?: "actor" | "scope" | "unmount") {
  let connected = phase !== "start",
    posts = 0,
    previews = 0;
  const reviews: unknown[] = [],
    retirements: unknown[] = [],
    jobs: unknown[] = [],
    busy: unknown[] = [];
  const alive = { current: true },
    latch = { current: false },
    connectivityGeneration = { current: 0 };
  const preview = {
    fileId: "file",
    expectedRevision: "revision",
    derivationId: "derivation",
    token: "token",
  };
  const file = {
    id: "file",
    revision: "revision",
    missing: false,
    access: { canAnalyze: true },
    titleCopy: { canRecover: true, derivationId: "derivation", role: "original" },
  };
  const data = { files: [file] };
  const liveContext = {
    current: { key: "context", scope: "/files", actor: "actor", role: "admin" },
  };
  const interrupt = (at: Phase) => {
    if (at !== phase) return;
    connected = false;
    onConnection(false);
    connected = true;
    onConnection(true);
    if (drift === "actor") liveContext.current.actor = "other";
    if (drift === "scope") liveContext.current.key = "other";
    if (drift === "unmount") alive.current = false;
  };
  const env = {
    isOnline: () => connected,
    connectivityGeneration,
    alive,
    latch,
    parent: { current: () => true },
    liveContext,
    contextKey: "context",
    current: true,
    activeJob: false,
    path: "/files",
    target: {},
    visibleReview: { preview, actor: "actor" },
    visibleRetirement: { preview, actor: "actor" },
    trackedJob: { preview, actor: "actor" },
    session: {
      data: { user: { id: "actor", role: "admin" } },
      refetch: async () => {
        interrupt("session");
        return { isError: false, data: { user: { id: "actor", role: "admin" } } };
      },
    },
    files: {
      refetch: async () => {
        interrupt("files");
        return { isError: false, data };
      },
    },
    api: async (_path: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        posts++;
        interrupt("post");
        return { jobId: "job" };
      }
      previews++;
      interrupt("preview");
      return preview;
    },
    setReview: (value: unknown) => reviews.push(value),
    setRetirement: (value: unknown) => retirements.push(value),
    setTrackedJob: (value: unknown) => jobs.push(value),
    setRequest: (value: unknown) => busy.push(value),
    setNotice: () => {},
    setConnectionLost: () => {},
    setTimedOut: () => {},
    pollStart: { current: 0 },
    polls: { current: 0 },
    jobRun: { current: 0 },
    isRecordedFlac: () => true,
    isRecordedMp3: () => false,
    parseMusicTrackFileAck: (value: unknown) => value,
    parseMusicTitleCopyAck: (value: unknown) => value,
    parseMusicTitleCopyPreview: (value: unknown) => value,
    parseMusicTitleCopyRetirementPreview: (value: unknown) => value,
    assertMusicTitleCopyUnchanged: () => {},
    assertMusicTitleCopyRetirementUnchanged: () => {},
  };
  expect(functions.size).toBe(5);
  expect(disconnect).not.toBe("");
  const text = `${[...functions.values()].join("\n")}\nglobalThis.disconnect = (${disconnect});
    globalThis.run = () => ${
      operation === "analysis"
        ? 'analyze("file", "revision")'
        : operation.startsWith("retirement") || operation === "retire"
          ? `retire("file", "revision", "derivation", ${operation === "retire"})`
          : `titleCopy("file", "revision", ${operation === "copy"}, ${operation === "recover"}, ${operation === "recover" ? '"derivation"' : "undefined"})`
    };`;
  const context = runInNewContext(
    ts.transpileModule(text, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText + "\n({ run, disconnect })",
    env
  ) as { run: () => Promise<void>; disconnect: (online: boolean) => void };
  const onConnection = context.disconnect;
  return {
    run: context.run,
    reviews,
    retirements,
    jobs,
    busy,
    latch,
    counts: () => ({ posts, previews }),
  };
}
const operations: Operation[] = [
  "analysis",
  "preview",
  "copy",
  "recover",
  "retirement-preview",
  "retire",
];
it.each(operations)("%s refuses offline start without reads or writes", async (operation) => {
  const h = harness(operation, "start");
  await h.run();
  expect(h.counts()).toEqual({ posts: 0, previews: 0 });
  expect(h.jobs).toEqual([]);
});
it.each(
  operations.flatMap((op) =>
    ["session", "files", ...(["analysis", "recover"].includes(op) ? [] : ["preview"])].map(
      (phase) => [op, phase as Phase] as const
    )
  )
)("%s refuses a same-turn reconnect during %s", async (operation, phase) => {
  const h = harness(operation, phase);
  await h.run();
  expect(h.counts().posts).toBe(0);
  expect(h.jobs).toEqual([]);
  expect(h.reviews.filter(Boolean)).toEqual([]);
  expect(h.retirements.filter(Boolean)).toEqual([]);
  expect(h.latch.current).toBe(false);
  expect(h.busy.at(-1)).toBeNull();
});
it.each(operations)("%s still supports a fresh online operation", async (operation) => {
  const h = harness(operation, "none");
  await h.run();
  if (["preview", "retirement-preview"].includes(operation)) {
    expect(h.counts().posts).toBe(0);
    expect([...h.reviews, ...h.retirements].filter(Boolean)).toHaveLength(1);
  } else {
    expect(h.counts().posts).toBe(1);
    expect(h.jobs).toHaveLength(1);
  }
});
it.each(["analysis", "copy", "recover", "retire"] as const)(
  "%s retains a valid late acknowledgement as history, without replay",
  async (operation) => {
    const h = harness(operation, "post");
    await h.run();
    expect(h.counts().posts).toBe(1);
    expect(h.jobs).toHaveLength(1);
    expect(h.jobs[0]).toMatchObject({ jobId: "job", actor: "actor", scope: "/files" });
    expect(h.reviews.filter(Boolean)).toEqual([]);
    expect(h.retirements.filter(Boolean)).toEqual([]);
  }
);
it.each(["actor", "scope", "unmount"] as const)(
  "does not expose a late receipt after %s drift",
  async (drift) => {
    const h = harness("copy", "post", drift);
    await h.run();
    expect(h.counts().posts).toBe(1);
    expect(h.jobs).toEqual([]);
  }
);
