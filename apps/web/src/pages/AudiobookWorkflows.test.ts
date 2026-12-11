import { readFileSync } from "node:fs";
import { runInNewContext as runInVm } from "node:vm";
import { t } from "../i18n/messages.js";

// Production snippets evaluated here call the catalog (audit W13); English is the test locale.
const runInNewContext = (code: string, context: Record<string, unknown> = {}, ...rest: unknown[]) =>
  runInVm(code, Object.assign(context, { t: context.t ?? t, tr: context.tr ?? t }), ...(rest as []));
import ts from "typescript";
import { expect, it, vi } from "vitest";
import { MutationObserver, QueryClient, onlineManager } from "@tanstack/react-query";

function saveOptions(api: (...args: unknown[]) => Promise<unknown>, globals: object = {}) {
  const source = ts.createSourceFile(
    "AudiobookWorkflows.tsx",
    readFileSync(new URL("./AudiobookWorkflows.tsx", import.meta.url), "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  let options: ts.ObjectLiteralExpression | undefined;
  function visit(node: ts.Node) {
    if (
      ts.isVariableDeclaration(node) &&
      node.name.getText(source) === "save" &&
      node.initializer &&
      ts.isCallExpression(node.initializer)
    ) {
      const first = node.initializer.arguments[0];
      if (first && ts.isObjectLiteralExpression(first)) options = first;
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (!options) throw new Error("production save options missing");
  const property = (name: string) =>
    options!.properties.find(
      (item) => ts.isPropertyAssignment(item) && item.name.getText(source) === name
    ) as ts.PropertyAssignment | undefined;
  const mutation = property("mutationFn");
  if (!mutation) throw new Error("production chapter mutation missing");
  const helpers = source.statements
    .filter(
      (node) =>
        ts.isFunctionDeclaration(node) &&
        ["chapterSnapshot", "parseChapterReview"].includes(node.name?.text ?? "")
    )
    .map((node) => node.getText(source))
    .join("\n");
  const code = ts.transpile(`${helpers}\n(${mutation.initializer.getText(source)})`, {
    target: ts.ScriptTarget.ES2022,
  });
  const mutationFn = runInNewContext(code, {
    api,
    editionId: "edition",
    structuredClone,
    ...globals,
  }) as (body: unknown) => Promise<unknown>;
  return {
    mutationFn,
    onSuccess: runInNewContext(
      ts.transpile(`(${property("onSuccess")!.initializer.getText(source)})`, {
        target: ts.ScriptTarget.ES2022,
      }),
      { api, ...globals }
    ) as (result: unknown) => Promise<void>,
    onError: runInNewContext(
      ts.transpile(`${helpers}\n(${property("onError")!.initializer.getText(source)})`, {
        target: ts.ScriptTarget.ES2022,
      }),
      { api, ...globals }
    ) as (error: Error, ticket: unknown) => Promise<void>,
    ...(property("networkMode")
      ? {
          networkMode: JSON.parse(property("networkMode")!.initializer.getText(source)) as "always",
        }
      : {}),
    ...(property("retry")
      ? { retry: JSON.parse(property("retry")!.initializer.getText(source)) as false }
      : {}),
  };
}

it("refuses an offline chapter save without pausing or replaying it on reconnect", async () => {
  const client = new QueryClient();
  client.mount();
  onlineManager.setOnline(false);
  const api = vi.fn(async () => ({ locked: true, chapters: [] }));
  const observer = new MutationObserver(
    client,
    saveOptions(api, {
      current: { current: { actorId: "actor", canEdit: true } },
      epoch: { current: 1 },
      connectivity: { current: 1 },
      alive: { current: true },
      navigator: { onLine: false },
    })
  );
  const unsubscribe = observer.subscribe(() => {});
  const pending = observer.mutate({
    editionId: "edition",
    actorId: "actor",
    epoch: 1,
    connectivity: 1,
    baseline: "[]",
    duration: null,
    body: [],
  });
  void pending.catch(() => {});
  try {
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(observer.getCurrentResult().isPaused).toBe(false);
    await expect(pending).rejects.toThrow(/offline/i);
    expect(api).not.toHaveBeenCalled();
    onlineManager.setOnline(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(api).not.toHaveBeenCalled();
  } finally {
    onlineManager.setOnline(true);
    await pending.catch(() => {});
    unsubscribe();
    client.unmount();
    client.clear();
  }
});

function fixture() {
  const current = { current: { editionId: "edition", actorId: "actor", canEdit: true } };
  const epoch = { current: 1 },
    connectivity = { current: 1 },
    alive = { current: true };
  const responses: Record<string, unknown> = {
    "/auth/session": { user: { id: "actor", role: "admin" } },
    "/operations/observe": { observe: false },
    "/audiobooks/edition/chapters": {
      editionId: "edition",
      totalDurationSeconds: null,
      chapters: [],
      revision: "a".repeat(64),
    },
  };
  const ticket = {
    editionId: "edition",
    actorId: "actor",
    epoch: 1,
    connectivity: 1,
    baseline: "[]",
    duration: null,
    expectedRevision: "a".repeat(64),
    chapterQueryKey: ["audiobook-chapter-snapshot", "edition", "actor", 1],
    body: [{ idx: 0, title: "Reviewed", startSeconds: 0, endSeconds: 10 }],
  };
  let afterRead: (() => void) | undefined;
  let acknowledgement: unknown;
  const api = vi.fn(async (...args: unknown[]) => {
    const [url, options] = args;
    if ((options as { method?: string } | undefined)?.method === "PUT")
      return (
        acknowledgement ?? {
          editionId: "edition",
          totalDurationSeconds: null,
          revision: "b".repeat(64),
          locked: true,
          chapters: ticket.body.map((chapter) => ({ ...chapter, locked: true, source: "manual" })),
        }
      );
    const result = structuredClone(responses[url as string]);
    afterRead?.();
    return result;
  });
  const globals = { current, epoch, connectivity, alive, navigator: { onLine: true } };
  const options = saveOptions(api, globals);
  return {
    current,
    epoch,
    connectivity,
    alive,
    responses,
    ticket,
    api,
    options,
    globals,
    afterRead(fn: () => void) {
      afterRead = fn;
    },
    acknowledgement(value: unknown) {
      acknowledgement = value;
    },
    puts() {
      return api.mock.calls.filter(
        ([, options]) => (options as { method?: string } | undefined)?.method === "PUT"
      );
    },
  };
}

it("freshly verifies actor, mode and chapter baseline before one confirmed PUT", async () => {
  const f = fixture();
  expect(f.options.networkMode).toBe("always");
  expect(f.options.retry).toBe(false);
  expect(await f.options.mutationFn(f.ticket)).toEqual({
    ticket: f.ticket,
    chapters: f.ticket.body.map((chapter) => ({ ...chapter, locked: true, source: "manual" })),
    snapshot: {
      editionId: "edition",
      totalDurationSeconds: null,
      revision: "b".repeat(64),
      locked: true,
      chapters: f.ticket.body.map((chapter) => ({ ...chapter, locked: true, source: "manual" })),
    },
  });
  expect(f.api.mock.calls.slice(0, 3).map(([url]) => url)).toEqual([
    "/auth/session",
    "/operations/observe",
    "/audiobooks/edition/chapters",
  ]);
  expect(f.puts()).toHaveLength(1);
  expect(JSON.parse((f.puts()[0]![1] as { body: string }).body)).toEqual({
    chapters: f.ticket.body,
    expectedRevision: f.ticket.expectedRevision,
  });
});

it("retains a verified committed ACK when the following detail refresh fails", async () => {
  const f = fixture();
  const setDrafts = vi.fn(),
    setNotice = vi.fn(),
    setConfirmed = vi.fn();
  const qc = {
    fetchQuery: vi.fn(async () => {
      throw new Error("refresh503");
    }),
    setQueryData: vi.fn(),
  };
  const options = saveOptions(f.api, { ...f.globals, setDrafts, setNotice, setConfirmed, qc });
  const ack = await f.options.mutationFn(f.ticket);
  await expect(options.onSuccess(ack)).resolves.toBeUndefined();
  expect(setDrafts).toHaveBeenCalledWith(null);
  expect(setNotice).toHaveBeenCalledWith(expect.stringMatching(/saved.*not.*refreshed/i));
  expect(f.puts()).toHaveLength(1);
});

it("keeps malformed error-refresh data out of the actual Query cache", async () => {
  const f = fixture();
  const client = new QueryClient();
  const before = f.responses["/audiobooks/edition/chapters"];
  client.setQueryData(f.ticket.chapterQueryKey, before);
  f.responses["/audiobooks/edition/chapters"] = null;
  const options = saveOptions(f.api, { ...f.globals, qc: client });
  try {
    await options.onError(new Error("conflict409"), f.ticket);
    expect(client.getQueryState(f.ticket.chapterQueryKey)?.status).toBe("error");
    expect(client.getQueryData(f.ticket.chapterQueryKey)).toEqual(before);
    expect(f.puts()).toHaveLength(0);
  } finally {
    client.clear();
  }
});

it("binds the accepted success notice to its current actor, Edition and monotonic generation", () => {
  const source = ts.createSourceFile(
    "AudiobookWorkflows.tsx",
    readFileSync(new URL("./AudiobookWorkflows.tsx", import.meta.url), "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  let expression: ts.Expression | undefined;
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "hasCurrentAck")
      expression = node.initializer;
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (!expression) throw new Error("production ACK scope guard missing");
  const code = ts.transpile(`(${expression.getText(source)})`, { target: ts.ScriptTarget.ES2022 });
  const state = {
    confirmed: { actorId: "actor", editionId: "edition", epoch: 1 },
    actorId: "actor",
    editionId: "edition",
    epoch: { current: 1 },
  };
  expect(runInNewContext(code, state)).toBe(true);
  expect(runInNewContext(code, { ...state, actorId: "other-admin" })).toBe(false);
  expect(runInNewContext(code, { ...state, editionId: "other-edition" })).toBe(false);
  expect(runInNewContext(code, { ...state, epoch: { current: 3 } })).toBe(false);
});

it.each([
  ["/auth/session", { user: { id: "other-admin", role: "admin" } }],
  ["/auth/session", { user: { id: "actor", role: "viewer" } }],
  ["/auth/session", null],
  ["/operations/observe", { observe: true }],
  ["/operations/observe", { observe: "false" }],
  [
    "/audiobooks/edition/chapters",
    { editionId: "edition", totalDurationSeconds: null, chapters: [], revision: "c".repeat(64) },
  ],
  [
    "/audiobooks/edition/chapters",
    {
      editionId: "other-edition",
      totalDurationSeconds: null,
      chapters: [],
      revision: "a".repeat(64),
    },
  ],
  [
    "/audiobooks/edition/chapters",
    { editionId: "edition", totalDurationSeconds: 20, chapters: [], revision: "a".repeat(64) },
  ],
  [
    "/audiobooks/edition/chapters",
    {
      editionId: "edition",
      revision: "a".repeat(64),
      totalDurationSeconds: null,
      chapters: [
        {
          idx: 0,
          title: "Changed",
          startSeconds: 0,
          endSeconds: null,
          locked: true,
          source: "manual",
        },
      ],
    },
  ],
] as const)("refuses stale or unverified preflight %s %j without a PUT", async (url, response) => {
  const f = fixture();
  f.responses[url] = response;
  await expect(f.options.mutationFn(f.ticket)).rejects.toThrow(/changed|permissions/i);
  expect(f.puts()).toHaveLength(0);
});

it.each([
  null,
  {},
  { editionId: "edition", totalDurationSeconds: null, chapters: [null], revision: "a".repeat(64) },
  { editionId: "edition", totalDurationSeconds: null, chapters: [], revision: "invalid" },
])("holds a malformed chapter review %j before PUT", async (response) => {
  const f = fixture();
  f.responses["/audiobooks/edition/chapters"] = response;
  await expect(f.options.mutationFn(f.ticket)).rejects.toThrow(/invalid chapter review/i);
  expect(f.puts()).toHaveLength(0);
});

it.each(["actor-aba", "offline-aba", "unmount", "denial"])(
  "revokes a pending preflight after %s",
  async (drift) => {
    const f = fixture();
    f.afterRead(() => {
      if (drift === "actor-aba") f.epoch.current += 2;
      if (drift === "offline-aba") f.connectivity.current += 2;
      if (drift === "unmount") f.alive.current = false;
      if (drift === "denial") f.current.current.canEdit = false;
    });
    await expect(f.options.mutationFn(f.ticket)).rejects.toThrow(/authority changed/i);
    expect(f.puts()).toHaveLength(0);
  }
);

it.each([
  { locked: false, chapters: [] },
  { locked: true, chapters: [] },
  {
    locked: true,
    chapters: [
      {
        idx: 0,
        title: "Different",
        startSeconds: 0,
        endSeconds: 10,
        locked: true,
        source: "manual",
      },
    ],
  },
])("refuses an unverified acknowledgement %j", async (ack) => {
  const f = fixture();
  f.acknowledgement(ack);
  await expect(f.options.mutationFn(f.ticket)).rejects.toThrow(/unverified.*acknowledgement/i);
  expect(f.puts()).toHaveLength(1);
});
