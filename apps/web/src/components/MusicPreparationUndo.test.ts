import { readFileSync } from "node:fs";
import { runInNewContext } from "../i18n/test-context.js";
import ts from "typescript";
import { expect, it } from "vitest";
import { MutationObserver, QueryClient } from "@tanstack/react-query";

const source = ts.createSourceFile(
  "MusicPreparationUndo.tsx",
  readFileSync(new URL("./MusicPreparationUndo.tsx", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
let mutation: ts.ArrowFunction | undefined;
let begin: ts.ArrowFunction | undefined, cancel: ts.ArrowFunction | undefined;
const modes: string[] = [];
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.initializer && ts.isArrowFunction(node.initializer)) {
    if (node.name.getText(source) === "beginUndo") begin = node.initializer;
    if (node.name.getText(source) === "cancelUndo") cancel = node.initializer;
  }
  if (
    ts.isPropertyAssignment(node) &&
    node.name.getText(source) === "mutationFn" &&
    ts.isArrowFunction(node.initializer)
  )
    mutation = node.initializer;
  if (ts.isPropertyAssignment(node) && node.name.getText(source) === "networkMode")
    modes.push(node.initializer.getText(source));
  ts.forEachChild(node, visit);
}
visit(source);
function fixture() {
  const data = { user: { id: "fixture-admin", role: "admin" } };
  const current = {
    revision: "a".repeat(64),
    slots: [{ id: "slot-one" }],
    access: { canUndo: true },
  };
  const busy = { current: true },
    alive = { current: true },
    epoch = { current: 0 };
  const live = { current: { data, isError: false } };
  const submitted = {
    current: { saved: current, actorId: data.user.id, generation: epoch.current } as unknown,
  };
  const states = {
    busy: [true] as boolean[],
    flight: [true] as boolean[],
    notice: [] as string[],
    uncertain: [] as boolean[],
  };
  let online = true,
    posts = 0,
    refreshes = 0;
  const context = {
    current,
    busy,
    running: { current: false },
    alive,
    epoch,
    live,
    submitted,
    readiness: { current: true },
    confirmedRevision: "confirmed",
    confirmationKey: "confirmed",
    uncertain: false,
    albumId: "album",
    path: "/music/albums/album/representations/setup/undo",
    onlineManager: { isOnline: () => online },
    session: { data, refetch: async () => ({ isSuccess: true, isError: false, data }) },
    review: { refetch: async () => ({ isSuccess: true, isError: false, data: current }) },
    api: async () => {
      posts++;
      return { status: "unconfigured", slots: [] };
    },
    parseMusicRepresentationReadiness: (value: unknown) => value,
    onBusy: (value: boolean) => states.busy.push(value),
    setInFlight: (value: boolean) => states.flight.push(value),
    setOpen: () => {},
    undo: { mutate: (_ticket: unknown) => {} },
    onUndone: async () => {
      refreshes++;
    },
    setNotice: (value: string) => states.notice.push(value),
    setConfirmedRevision: () => {},
    setUncertain: (value: boolean) => states.uncertain.push(value),
  };
  const execute = (callback = mutation!) => {
    const run = runInNewContext(
      ts.transpileModule(`(${callback.getText(source)})`, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText,
      context
    ) as (ticket?: unknown) => Promise<void>;
    return () => run(callback === mutation ? submitted.current : undefined);
  };
  return {
    context,
    states,
    execute,
    offline: () => {
      online = false;
    },
    posts: () => posts,
    refreshes: () => refreshes,
  };
}
it("uses non-pausing read and write boundaries", () => {
  expect(mutation).toBeDefined();
  expect(modes).toEqual(['"always"', '"always"']);
});
it("sends one reviewed command and releases parent state", async () => {
  const f = fixture();
  await f.execute()();
  expect(f.posts()).toBe(1);
  expect(f.refreshes()).toBe(1);
  expect(f.states.busy).toEqual([true, false]);
  expect(f.states.notice).toEqual(["Unused preparation undone."]);
});
it.each([
  "offline",
  "readiness",
  "disconnect-ABA",
  "scope-ABA",
  "unmounted",
  "role",
  "revision",
  "access",
  "session-error",
  "actor-error",
])("does not send after %s preflight drift", async (kind) => {
  const f = fixture();
  f.context.review.refetch = async () => {
    if (kind === "offline") f.offline();
    if (kind === "readiness") f.context.readiness.current = false;
    if (["disconnect-ABA", "scope-ABA"].includes(kind)) f.context.epoch.current += 2;
    if (kind === "unmounted") f.context.alive.current = false;
    if (kind === "role") f.context.live.current.data.user.role = "user";
    if (kind === "session-error") f.context.live.current.isError = true;
    return {
      isSuccess: true,
      isError: false,
      data: {
        ...f.context.current,
        revision: kind === "revision" ? "b".repeat(64) : f.context.current.revision,
        access: { canUndo: kind !== "access" },
      },
    };
  };
  if (kind === "actor-error")
    f.context.session.refetch = async () => ({
      isSuccess: true,
      isError: true,
      data: f.context.session.data,
    });
  await f.execute()();
  expect(f.posts()).toBe(0);
  expect(f.refreshes()).toBe(0);
  expect(f.states.busy).toEqual([true, false]);
  expect(f.context.busy.current).toBe(false);
});
it("retains a validated late offline acknowledgement without another request or paused refresh", async () => {
  const f = fixture();
  const original = f.context.api;
  f.context.api = async () => {
    const result = await original();
    f.offline();
    return result;
  };
  await f.execute()();
  expect(f.posts()).toBe(1);
  expect(f.refreshes()).toBe(0);
  expect(f.states.notice).toEqual(["Unused preparation undone."]);
  expect(f.states.busy).toEqual([true, false]);
});
it("a double click cannot submit a second command", async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const original = f.context.session.refetch;
  f.context.session.refetch = async () => {
    await gate;
    return original();
  };
  const callback = f.execute();
  const first = callback();
  await callback();
  release();
  await first;
  expect(f.posts()).toBe(1);
  expect(f.states.busy).toEqual([true, false]);
});
it("claims a click synchronously before scheduling a mutation", () => {
  const f = fixture();
  let calls = 0;
  f.context.busy.current = false;
  f.states.busy.length = 0;
  f.context.undo.mutate = () => {
    calls++;
  };
  const start = f.execute(begin!);
  start();
  start();
  expect(calls).toBe(1);
  expect(f.context.busy.current).toBe(true);
  expect(f.states.busy).toEqual([true]);
});
it("captures submission authority before the asynchronous callback can observe a reconnect", async () => {
  const f = fixture();
  f.context.busy.current = false;
  f.states.busy.length = 0;
  f.execute(begin!)();
  f.context.epoch.current += 2;
  await f.execute()();
  expect(f.posts()).toBe(0);
  expect(f.states.busy).toEqual([true, false]);
  expect(f.context.busy.current).toBe(false);
});
it("an early-returning MutationObserver does not release the independent barrier, and Cancel revokes dispatch", async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const original = f.context.session.refetch;
  f.context.session.refetch = async () => {
    await gate;
    return original();
  };
  const client = new QueryClient();
  const observer = new MutationObserver(client, {
    mutationFn: f.execute(),
    networkMode: "always",
    retry: false,
  });
  const first = observer.mutate();
  await Promise.resolve();
  await observer.mutate();
  expect(observer.getCurrentResult().isPending).toBe(false);
  expect(f.states.flight.at(-1)).toBe(true);
  expect(f.context.busy.current).toBe(true);
  f.execute(cancel!)();
  release();
  await first;
  expect(f.posts()).toBe(0);
  expect(f.states.flight).toEqual([true, false]);
  expect(f.states.busy).toEqual([true, false]);
  client.clear();
});
