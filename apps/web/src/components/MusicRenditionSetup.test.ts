import { readFileSync } from "node:fs";
import { runInNewContext } from "../i18n/test-context.js";
import ts from "typescript";
import { expect, it } from "vitest";
import { MutationObserver, QueryClient, onlineManager } from "@tanstack/react-query";

const source = ts.createSourceFile(
  "MusicRenditionSetup.tsx",
  readFileSync(new URL("./MusicRenditionSetup.tsx", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
let mutation: ts.ArrowFunction | undefined,
  begin: ts.ArrowFunction | undefined,
  reportBusy: ts.ArrowFunction | undefined;
const modes: string[] = [];
function visit(node: ts.Node) {
  if (
    ts.isJsxAttribute(node) &&
    node.name.getText(source) === "onBusy" &&
    node.initializer &&
    ts.isJsxExpression(node.initializer) &&
    node.initializer.expression &&
    ts.isArrowFunction(node.initializer.expression)
  )
    reportBusy = node.initializer.expression;
  if (
    ts.isVariableDeclaration(node) &&
    node.name.getText(source) === "beginPrepare" &&
    node.initializer &&
    ts.isArrowFunction(node.initializer)
  )
    begin = node.initializer;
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
  const data = { user: { id: "actor", role: "admin" } };
  const current = {
    revision: "a".repeat(64),
    access: { canPrepare: true },
    slots: [{ key: "flac", root: { id: "root" }, target: { tier: "lossless", codec: "flac" } }],
  };
  const session = {
    data,
    isError: false,
    refetch: async () => ({ isSuccess: true, isError: false, data }),
  };
  const states = {
    busy: [] as boolean[],
    flight: [] as boolean[],
    notice: [] as string[],
    uncertain: [] as boolean[],
  };
  let online = true,
    posts = 0,
    previews = 0,
    refreshes = 0;
  const context = {
    current,
    session,
    live: { current: session },
    alive: { current: true },
    locked: { current: false },
    running: { current: false },
    epoch: { current: 0 },
    submitted: { current: null as unknown },
    uncertain: false,
    albumId: "album",
    editionId: "edition",
    profileId: "profile",
    path: "/setup",
    onlineManager: { isOnline: () => online },
    preview: {
      refetch: async () => {
        previews++;
        return { isSuccess: true, isError: false, data: current };
      },
    },
    api: async () => {
      posts++;
      return {
        editionId: "edition",
        status: "prepared",
        slots: [
          {
            key: "flac",
            root: { id: "root" },
            profile: { id: "profile" },
            target: current.slots[0]!.target,
          },
        ],
      };
    },
    reviewedRenditionSetupChange: () => ({}),
    parseMusicRepresentationReadiness: (v: unknown) => v,
    onPrepared: async () => {
      refreshes++;
    },
    onBusy: (v: boolean) => {
      states.busy.push(v);
    },
    setInFlight: (v: boolean) => states.flight.push(v),
    setNotice: (v: string) => states.notice.push(v),
    setUncertain: (v: boolean) => states.uncertain.push(v),
    structuredClone,
    save: { mutate: (_ticket: unknown) => {} },
  };
  const compile = (callback: ts.ArrowFunction) =>
    runInNewContext(
      ts.transpileModule(`(${callback.getText(source)})`, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText,
      context
    ) as (ticket?: unknown) => Promise<void>;
  const start = () => {
    if (begin) compile(begin)();
  };
  const run = () => compile(mutation!)(context.submitted.current);
  return {
    context,
    states,
    start,
    run,
    posts: () => posts,
    previews: () => previews,
    refreshes: () => refreshes,
    offline: () => {
      online = false;
    },
    reconnect: () => {
      online = true;
    },
  };
}
it("uses non-pausing read and mutation boundaries", () => {
  expect(mutation).toBeDefined();
  expect(modes.filter((v) => v === '"always"').length).toBeGreaterThanOrEqual(2);
});
it("prepares once and releases parent state", async () => {
  const f = fixture();
  f.start();
  await f.run();
  expect(f.posts()).toBe(1);
  expect(f.refreshes()).toBe(1);
  expect(f.states.busy).toEqual([true, false]);
  expect(f.context.locked.current).toBe(false);
});
it("releases parent busy state when role revocation unmounts the preflight child", async () => {
  const f = fixture();
  f.start();
  f.context.session.refetch = async () => {
    f.context.alive.current = false;
    return { isSuccess: true, isError: false, data: { user: { id: "actor", role: "user" } } };
  };
  await f.run();
  expect(f.posts()).toBe(0);
  expect(f.previews()).toBe(0);
  expect(f.refreshes()).toBe(0);
  expect(f.states.busy).toEqual([true, false]);
  expect(f.context.locked.current).toBe(false);
});
it.each(["disconnect-ABA", "actor", "role", "session-error", "unmounted", "preview-error"])(
  "does not send after %s during preview preflight",
  async (kind) => {
    const f = fixture();
    f.start();
    f.context.preview.refetch = async () => {
      if (kind === "disconnect-ABA") {
        f.offline();
        f.context.epoch.current++;
        f.reconnect();
        f.context.epoch.current++;
      }
      if (kind === "actor")
        f.context.live.current.data = { user: { id: "other-admin", role: "admin" } };
      if (kind === "role") f.context.live.current.data = { user: { id: "actor", role: "user" } };
      if (kind === "session-error") f.context.live.current.isError = true;
      if (kind === "unmounted") f.context.alive.current = false;
      return {
        isSuccess: kind !== "preview-error",
        isError: kind === "preview-error",
        data: f.context.current,
      };
    };
    await f.run();
    expect(f.posts()).toBe(0);
    expect(f.states.busy).toEqual([true, false]);
  }
);
it("captures the click before callback startup and rejects intervening reconnect", async () => {
  const f = fixture();
  f.start();
  f.context.epoch.current += 2;
  await f.run();
  expect(f.posts()).toBe(0);
});
it("claims only one submission synchronously", () => {
  const f = fixture();
  let calls = 0;
  f.context.save.mutate = () => {
    calls++;
  };
  expect(begin).toBeDefined();
  f.start();
  f.start();
  expect(calls).toBe(1);
  expect(f.states.busy).toEqual([true]);
});
it("real Query does not pause or replay an offline submission", async () => {
  const f = fixture();
  f.start();
  f.offline();
  const client = new QueryClient();
  const observer = new MutationObserver(client, {
    mutationFn: f.run,
    retry: false,
    ...(modes.includes('"always"') ? { networkMode: "always" as const } : {}),
  });
  onlineManager.setOnline(false);
  const pending = observer.mutate();
  try {
    await Promise.resolve();
    await Promise.resolve();
    expect(observer.getCurrentResult().isPaused).toBe(false);
  } finally {
    f.reconnect();
    f.context.epoch.current++;
    onlineManager.setOnline(true);
    await client.resumePausedMutations();
    await pending;
    client.clear();
  }
  expect(f.posts()).toBe(0);
});
it("early-returning real MutationObserver cannot release the independent barrier", async () => {
  const f = fixture();
  f.start();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const refetch = f.context.session.refetch;
  f.context.session.refetch = async () => {
    await gate;
    return refetch();
  };
  const client = new QueryClient();
  const observer = new MutationObserver(client, {
    mutationFn: f.run,
    retry: false,
    networkMode: "always",
  });
  const first = observer.mutate();
  await Promise.resolve();
  await observer.mutate();
  try {
    expect(observer.getCurrentResult().isPending).toBe(false);
    expect(f.states.flight.at(-1)).toBe(true);
    expect(f.context.locked.current).toBe(true);
  } finally {
    f.context.alive.current = false;
    f.context.epoch.current++;
    release();
    await first;
    client.clear();
  }
  expect(f.posts()).toBe(0);
  expect(f.states.busy).toEqual([true, false]);
});

it("old child release cannot clear a newer real Query submission", async () => {
  let pending = 0;
  const report: (value: boolean) => void = reportBusy
    ? runInNewContext(
        ts.transpileModule(`(${reportBusy.getText(source)})`, {
          compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
        }).outputText,
        {
          setPending: (update: (value: number) => number) => {
            pending = update(pending);
          },
        }
      )
    : (value: boolean) => {
        pending = value ? 1 : 0;
      };
  const old = fixture(),
    fresh = fixture();
  old.context.onBusy = report;
  fresh.context.onBusy = report;
  let releaseOld!: () => void, releaseFresh!: () => void;
  const oldGate = new Promise<void>((resolve) => {
    releaseOld = resolve;
  });
  const freshGate = new Promise<void>((resolve) => {
    releaseFresh = resolve;
  });
  const oldRefetch = old.context.session.refetch,
    freshRefetch = fresh.context.session.refetch;
  old.context.session.refetch = async () => {
    await oldGate;
    return oldRefetch();
  };
  fresh.context.session.refetch = async () => {
    await freshGate;
    return freshRefetch();
  };
  const client = new QueryClient();
  const oldObserver = new MutationObserver(client, { mutationFn: old.run, networkMode: "always" });
  const freshObserver = new MutationObserver(client, {
    mutationFn: fresh.run,
    networkMode: "always",
  });
  old.start();
  const first = oldObserver.mutate();
  await Promise.resolve();
  old.context.alive.current = false;
  old.context.epoch.current++;
  fresh.start();
  const second = freshObserver.mutate();
  await Promise.resolve();
  try {
    releaseOld();
    await first;
    expect(pending).toBe(1);
    expect(fresh.states.flight.at(-1)).toBe(true);
    expect(old.posts()).toBe(0);
  } finally {
    releaseOld();
    releaseFresh();
    await first;
    await second;
    client.clear();
  }
  expect(pending).toBe(0);
  expect(fresh.posts()).toBe(1);
});
