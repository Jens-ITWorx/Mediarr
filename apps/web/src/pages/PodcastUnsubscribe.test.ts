import { existsSync, readFileSync } from "node:fs";
import { runInNewContext as runInVm } from "node:vm";
import { t } from "../i18n/messages.js";

// Production snippets evaluated here call the catalog (audit W13); English is the test locale.
const runInNewContext = (code: string, context: Record<string, unknown> = {}, ...rest: unknown[]) =>
  runInVm(code, Object.assign(context, { t: context.t ?? t, tr: context.tr ?? t }), ...(rest as []));
import ts from "typescript";
import { expect, it, vi } from "vitest";
import {
  MutationObserver,
  QueryClient,
  onlineManager,
  type MutationObserverOptions,
} from "@tanstack/react-query";
import { ApiRequestError } from "../lib/api.js";

interface Ticket {
  readonly kind: "unsubscribe" | "recycle";
  readonly episodeId: string | undefined;
  readonly fileAssetId: string | undefined;
  readonly actorId: string;
  readonly showId: string;
  readonly epoch: number;
  readonly connectivity: number;
}
const ack = { ok: true, filesKept: true, episodesRemoved: 2 };
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

function production(globals: Record<string, unknown>) {
  const removal = new URL("./PodcastRemoval.tsx", import.meta.url);
  const child = existsSync(removal)
    ? removal
    : new URL("./PodcastUnsubscribe.tsx", import.meta.url);
  const fileRecycle = globals.kind === "recycle";
  const legacy = !existsSync(child) || (fileRecycle && !existsSync(removal));
  const source = ts.createSourceFile(
    legacy ? "PodcastDetailPage.tsx" : "PodcastUnsubscribe.tsx",
    readFileSync(legacy ? new URL("./PodcastDetailPage.tsx", import.meta.url) : child, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  let options: ts.ObjectLiteralExpression | undefined;
  let cancel: ts.Expression | undefined;
  let lifecycle: ts.Expression | undefined;
  const callbacks = new Map<string, ts.Expression>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.getText(source) === "useLayoutEffect")
      lifecycle = node.arguments[0];
    if (ts.isVariableDeclaration(node) && node.initializer) {
      callbacks.set(node.name.getText(source), node.initializer);
      if (
        node.name.getText(source) ===
          (legacy && fileRecycle
            ? "removeFile"
            : existsSync(removal)
              ? "removal"
              : "unsubscribe") &&
        ts.isCallExpression(node.initializer) &&
        node.initializer.arguments[0] &&
        ts.isObjectLiteralExpression(node.initializer.arguments[0])
      )
        options = node.initializer.arguments[0];
    }
    if (
      legacy &&
      ts.isJsxAttribute(node) &&
      node.name.getText(source) === "onClick" &&
      node.initializer &&
      ts.isJsxExpression(node.initializer) &&
      node.initializer.expression &&
      node.initializer.expression
        .getText(source)
        .includes(fileRecycle ? "setConfirmRemove(null)" : "setConfirmUnsub(false)")
    )
      cancel = node.initializer.expression;
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!options) throw new Error("production unsubscribe options missing");
  const helpers = source.statements
    .filter((node) => ts.isFunctionDeclaration(node) && node.name?.text === "messageFor")
    .map((node) => node.getText(source))
    .join("\n");
  const context = {
    Error,
    ApiRequestError,
    structuredClone,
    encodeURIComponent,
    replaceWithRevision: false,
    completionNote: { current: undefined },
    ...globals,
  };
  const evaluate = (expression: ts.Expression) =>
    runInNewContext(
      ts.transpile(`${helpers}\n(${expression.getText(source)})`, {
        target: ts.ScriptTarget.ES2022,
      }),
      context
    );
  for (const name of ["isCurrent", "requestCurrent"]) {
    const expression = callbacks.get(name);
    if (expression) Object.assign(context, { [name]: evaluate(expression) });
  }
  const cancelExpression = legacy ? cancel : callbacks.get("cancel");
  if (!cancelExpression) throw new Error("production unsubscribe Cancel missing");
  return {
    legacy,
    options: evaluate(options) as MutationObserverOptions<unknown, Error, Ticket>,
    cancel: evaluate(cancelExpression) as () => void,
    begin: callbacks.has("begin") ? (evaluate(callbacks.get("begin")!) as () => void) : undefined,
    submit: callbacks.has("submit")
      ? (evaluate(callbacks.get("submit")!) as () => void)
      : undefined,
    mount: lifecycle ? (evaluate(lifecycle) as () => () => void) : undefined,
  };
}

function fixture(
  client: QueryClient,
  api: (...args: unknown[]) => Promise<unknown>,
  kind: "unsubscribe" | "recycle" = "unsubscribe",
  scope: { showId?: string; episodeId?: string; fileAssetId?: string } = {}
) {
  const showId = scope.showId ?? "show";
  const episodeId = kind === "recycle" ? (scope.episodeId ?? "episode") : undefined;
  const fileAssetId = kind === "recycle" ? (scope.fileAssetId ?? "reviewed-file") : undefined;
  const resourceKey = ["podcast-removal", showId, episodeId ?? "subscription"] as const;
  const ticket = Object.freeze({
    kind,
    episodeId,
    fileAssetId,
    actorId: "actor",
    showId,
    epoch: 1,
    connectivity: 1,
  });
  const navigate = vi.fn(),
    onComplete = vi.fn();
  const listeners = new Map<string, () => void>();
  const removal = { mutate: vi.fn() };
  const globals = {
    api,
    kind,
    episodeId,
    fileAssetId,
    resourceKey,
    qc: client,
    id: showId,
    showId,
    actorId: "actor",
    canDelete: true,
    navigate,
    onComplete,
    setNotice: vi.fn(),
    setError: vi.fn(),
    setSending: vi.fn(),
    setConfirmation: vi.fn(),
    setConfirmUnsub: vi.fn(),
    setConfirmRemove: vi.fn(),
    current: {
      current: { kind, episodeId, fileAssetId, actorId: "actor", showId, canDelete: true },
    },
    epoch: { current: 1 },
    connectivity: { current: 1 },
    alive: { current: true },
    pending: { current: ticket as Ticket | null },
    navigator: { onLine: true },
    confirmation: ticket as Ticket | null,
    unsubscribe: removal,
    removal,
    window: {
      addEventListener: (name: string, callback: () => void) => listeners.set(name, callback),
      removeEventListener: (name: string, callback: () => void) => {
        if (listeners.get(name) === callback) listeners.delete(name);
      },
    },
  };
  const compiled = production(globals);
  return { ...compiled, ticket, globals, navigate, onComplete, listeners };
}

it("refuses offline Confirm, then Cancel/reconnect without a paused or replayed DELETE", async () => {
  const client = new QueryClient({ defaultOptions: { mutations: { gcTime: 0, retry: false } } });
  client.mount();
  onlineManager.setOnline(false);
  const api = vi.fn(async (_url: unknown, _init?: unknown) => ack);
  const f = fixture(client, api);
  f.globals.navigator.onLine = false;
  const observer = new MutationObserver(client, f.options);
  const unsubscribe = observer.subscribe(() => {});
  const pending = observer.mutate(f.ticket);
  void pending.catch(() => {});
  try {
    await tick();
    const paused = observer.getCurrentResult().isPaused;
    f.cancel();
    f.globals.navigator.onLine = true;
    onlineManager.setOnline(true);
    await pending.catch(() => {});
    await tick();
    const deletes = api.mock.calls.filter(
      ([, init]) => (init as RequestInit | undefined)?.method === "DELETE"
    );
    expect(deletes, `offline mutation paused=${paused}`).toHaveLength(0);
    expect(paused).toBe(false);
  } finally {
    onlineManager.setOnline(true);
    await pending.catch(() => {});
    unsubscribe();
    client.unmount();
    client.clear();
  }
});

it("refuses offline file-recycle Confirm followed by Cancel/reconnect", async () => {
  const client = new QueryClient();
  client.mount();
  onlineManager.setOnline(false);
  const api = vi.fn(async (_url: unknown, _init?: unknown) => ({
    removed: true,
    tombstoneId: "receipt",
  }));
  const f = fixture(client, api, "recycle");
  f.globals.navigator.onLine = false;
  const observer = new MutationObserver(client, f.options);
  const unsubscribe = observer.subscribe(() => {});
  const result = observer.mutate(f.legacy ? ("episode" as never) : f.ticket);
  void result.catch(() => {});
  try {
    await tick();
    f.cancel();
    f.globals.navigator.onLine = true;
    onlineManager.setOnline(true);
    await result.catch(() => {});
    expect(
      api.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "DELETE")
    ).toEqual([]);
  } finally {
    onlineManager.setOnline(true);
    await result.catch(() => {});
    unsubscribe();
    client.unmount();
    client.clear();
  }
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const session = { user: { id: "actor", role: "admin" } };
const mode = { observe: false };
const detail = { show: { identityId: "show" } };
const episodeDetail = {
  episode: { identityId: "episode", showIdentityId: "show", fileAssetId: "reviewed-file" },
};
const recycleAck = { removed: true, reason: null, tombstoneId: "opaque-tombstone" };
function reply(url: unknown, init?: unknown): unknown {
  if ((init as RequestInit | undefined)?.method === "DELETE")
    return typeof url === "string" && url.endsWith("/file") ? recycleAck : ack;
  if (url === "/auth/session") return session;
  if (url === "/operations/observe") return mode;
  if (url === "/podcasts/show?limit=1") return detail;
  if (url === "/podcasts/show/episodes/episode") return episodeDetail;
  throw new Error(`Unexpected request ${String(url)}`);
}

async function withObserver(
  check: (
    h: ReturnType<typeof fixture> & {
      api: ReturnType<typeof vi.fn<typeof request>>;
      mutate: (ticket?: Ticket) => Promise<unknown>;
      deletes: () => number;
    }
  ) => Promise<void>,
  kind: "unsubscribe" | "recycle" = "unsubscribe"
) {
  const client = new QueryClient({ defaultOptions: { mutations: { gcTime: 0, retry: false } } });
  const previousOnline = onlineManager.isOnline();
  client.mount();
  onlineManager.setOnline(true);
  const api = vi.fn(request);
  const f = fixture(client, api, kind);
  const observer = new MutationObserver(client, f.options);
  const unsubscribe = observer.subscribe(() => {});
  const promises: Promise<unknown>[] = [];
  try {
    await check({
      ...f,
      api,
      mutate: (ticket = f.ticket) => {
        const promise = observer.mutate(ticket);
        void promise.catch(() => {});
        promises.push(promise);
        return promise;
      },
      deletes: () =>
        api.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "DELETE")
          .length,
    });
  } finally {
    onlineManager.setOnline(true);
    await Promise.allSettled(promises);
    unsubscribe();
    client.unmount();
    client.clear();
    onlineManager.setOnline(previousOnline);
  }
}
async function request(url: unknown, init?: unknown): Promise<unknown> {
  return reply(url, init);
}

const revocations = [
  [
    "actor",
    (g: ReturnType<typeof fixture>["globals"]) => {
      g.current.current.actorId = "other";
    },
  ],
  [
    "show",
    (g: ReturnType<typeof fixture>["globals"]) => {
      g.current.current.showId = "other";
    },
  ],
  [
    "permission",
    (g: ReturnType<typeof fixture>["globals"]) => {
      g.current.current.canDelete = false;
    },
  ],
  [
    "epoch",
    (g: ReturnType<typeof fixture>["globals"]) => {
      g.epoch.current += 1;
    },
  ],
  [
    "actor ABA",
    (g: ReturnType<typeof fixture>["globals"]) => {
      g.current.current.actorId = "other";
      g.epoch.current += 1;
      g.current.current.actorId = "actor";
      g.epoch.current += 1;
    },
  ],
  [
    "connectivity ABA",
    (g: ReturnType<typeof fixture>["globals"]) => {
      g.navigator.onLine = false;
      g.connectivity.current += 1;
      g.navigator.onLine = true;
      g.connectivity.current += 1;
    },
  ],
  [
    "unmount",
    (g: ReturnType<typeof fixture>["globals"]) => {
      g.alive.current = false;
    },
  ],
  [
    "offline",
    (g: ReturnType<typeof fixture>["globals"]) => {
      g.navigator.onLine = false;
    },
  ],
  [
    "different pending ticket",
    (g: ReturnType<typeof fixture>["globals"]) => {
      g.pending.current = Object.freeze({ ...g.pending.current! });
    },
  ],
] as const;

it.each(revocations)("refuses %s before any fresh read or DELETE", async (_name, revoke) => {
  await withObserver(async (h) => {
    revoke(h.globals);
    await expect(h.mutate()).rejects.toThrow();
    expect(h.api).not.toHaveBeenCalled();
    expect(h.onComplete).not.toHaveBeenCalled();
  });
});

it.each(revocations)("refuses %s while fresh reads are pending", async (_name, revoke) => {
  await withObserver(async (h) => {
    const hold = deferred<unknown>();
    const entered = deferred<void>();
    h.api.mockImplementation(async (url, init) => {
      if (url === "/auth/session") {
        entered.resolve();
        return hold.promise;
      }
      return reply(url, init);
    });
    const result = h.mutate();
    try {
      await entered.promise;
      revoke(h.globals);
    } finally {
      hold.resolve(session);
    }
    await expect(result).rejects.toThrow();
    expect(h.deletes()).toBe(0);
    expect(h.onComplete).not.toHaveBeenCalled();
  });
});

it("Cancel during fresh reads prevents DELETE and does not release pending early", async () => {
  await withObserver(async (h) => {
    const hold = deferred<unknown>();
    const entered = deferred<void>();
    h.api.mockImplementation(async (url, init) => {
      if (url === "/auth/session") {
        entered.resolve();
        return hold.promise;
      }
      return reply(url, init);
    });
    const result = h.mutate();
    try {
      await entered.promise;
      h.cancel();
      expect(h.globals.pending.current).toBe(h.ticket);
      h.begin?.();
      h.submit?.();
      expect(h.globals.unsubscribe.mutate).not.toHaveBeenCalled();
    } finally {
      hold.resolve(session);
    }
    await expect(result).rejects.toThrow();
    expect(h.deletes()).toBe(0);
    expect(h.globals.pending.current).toBeNull();
    expect(h.globals.setError.mock.calls).toEqual([[null]]);
  });
});

it("claims the ticket synchronously before observer startup and rejects duplicate Submit", async () => {
  await withObserver(async (h) => {
    const hold = deferred<unknown>();
    const entered = deferred<void>();
    h.api.mockImplementation(async (url, init) => {
      if (url === "/auth/session") {
        entered.resolve();
        return hold.promise;
      }
      return reply(url, init);
    });
    let result: Promise<unknown> | undefined;
    h.globals.pending.current = null;
    h.globals.unsubscribe.mutate.mockImplementation((ticket: Ticket) => {
      result = h.mutate(ticket);
    });
    h.submit!();
    expect(h.globals.pending.current).toBe(h.ticket);
    h.submit!();
    expect(h.globals.unsubscribe.mutate).toHaveBeenCalledTimes(1);
    try {
      await entered.promise;
      h.cancel();
    } finally {
      hold.resolve(session);
    }
    await expect(result).rejects.toThrow();
    expect(h.deletes()).toBe(0);
    expect(h.globals.pending.current).toBeNull();
  });
});

it("Begin captures and freezes scope; pending ownership prevents a second review", async () => {
  await withObserver(async (h) => {
    h.globals.pending.current = null;
    h.begin!();
    const ticket = h.globals.setConfirmation.mock.calls[0]![0] as Ticket;
    expect(ticket).toEqual(h.ticket);
    expect(Object.isFrozen(ticket)).toBe(true);
    h.globals.pending.current = h.ticket;
    h.begin!();
    expect(h.globals.setConfirmation).toHaveBeenCalledTimes(1);
    expect(h.api).not.toHaveBeenCalled();
  });
});

it("production connectivity listeners revoke fast offline/online ABA before callback startup", async () => {
  await withObserver(async (h) => {
    const cleanup = h.mount!();
    try {
      h.listeners.get("offline")!();
      h.listeners.get("online")!();
      expect(h.globals.epoch.current).toBe(h.ticket.epoch + 2);
      expect(h.globals.connectivity.current).toBe(h.ticket.connectivity + 2);
      await expect(h.mutate()).rejects.toThrow();
      expect(h.api).not.toHaveBeenCalled();
      expect(h.globals.setConfirmation.mock.calls).toEqual([[null], [null]]);
    } finally {
      cleanup();
    }
    expect(h.listeners.size).toBe(0);
    expect(h.globals.alive.current).toBe(false);
  });
});

it("production layout cleanup invalidates a pending callback without DELETE", async () => {
  await withObserver(async (h) => {
    const cleanup = h.mount!();
    cleanup();
    await expect(h.mutate()).rejects.toThrow();
    expect(h.api).not.toHaveBeenCalled();
    expect(h.onComplete).not.toHaveBeenCalled();
    expect(h.globals.setSending).not.toHaveBeenCalled();
  });
});

it.each([
  ["/auth/session", null],
  ["/auth/session", { user: { id: "other", role: "admin" } }],
  ["/auth/session", { user: { id: "actor", role: "viewer" } }],
  ["/auth/session", { user: { id: "actor" } }],
  ["/operations/observe", null],
  ["/operations/observe", {}],
  ["/operations/observe", { observe: true }],
  ["/operations/observe", { observe: "false" }],
  ["/operations/observe", { observe: 0 }],
  ["/podcasts/show?limit=1", null],
  ["/podcasts/show?limit=1", { show: {} }],
  ["/podcasts/show?limit=1", { show: { identityId: "other" } }],
])("refuses malformed/revoked preflight %s %j", async (failedUrl, value) => {
  await withObserver(async (h) => {
    h.api.mockImplementation(async (url, init) => (url === failedUrl ? value : reply(url, init)));
    await expect(h.mutate()).rejects.toThrow();
    expect(h.deletes()).toBe(0);
    expect(h.onComplete).not.toHaveBeenCalled();
    expect(h.globals.setError).toHaveBeenCalledTimes(1);
  });
});

it.each(["/auth/session", "/operations/observe", "/podcasts/show?limit=1"])(
  "does not retry or dispatch when fresh %s fails",
  async (failedUrl) => {
    await withObserver(async (h) => {
      h.api.mockImplementation(async (url, init) => {
        if (url === failedUrl) throw new Error("503 unavailable");
        return reply(url, init);
      });
      await expect(h.mutate()).rejects.toThrow("503");
      expect(h.api.mock.calls.filter(([url]) => url === failedUrl)).toHaveLength(1);
      expect(h.deletes()).toBe(0);
      expect(h.onComplete).not.toHaveBeenCalled();
    });
  }
);

it("dispatches one valid DELETE and completes once after consuming confirmation", async () => {
  await withObserver(async (h) => {
    expect(h.options.networkMode).toBe("always");
    expect(h.options.retry).toBe(false);
    expect(await h.mutate()).toBe(h.ticket);
    expect(h.api.mock.calls.map(([url]) => url)).toEqual([
      "/auth/session",
      "/operations/observe",
      "/podcasts/show?limit=1",
      "/podcasts/show",
    ]);
    expect(h.deletes()).toBe(1);
    expect(h.onComplete).toHaveBeenCalledTimes(1);
    expect(h.globals.setConfirmation).toHaveBeenCalledWith(null);
    expect(h.globals.setSending.mock.calls).toEqual([[true], [false]]);
    expect(h.globals.pending.current).toBeNull();
  });
});

it.each([
  null,
  {},
  { ...ack, ok: false },
  { ...ack, filesKept: false },
  { ...ack, episodesRemoved: "2" },
  { ...ack, episodesRemoved: -1 },
  { ...ack, episodesRemoved: 0.5 },
  { ...ack, episodesRemoved: Number.MAX_SAFE_INTEGER + 1 },
])("holds malformed DELETE acknowledgement %j", async (value) => {
  await withObserver(async (h) => {
    h.api.mockImplementation(async (url, init) =>
      (init as RequestInit | undefined)?.method === "DELETE" ? value : reply(url, init)
    );
    await expect(h.mutate()).rejects.toThrow("acknowledgement");
    expect(h.deletes()).toBe(1);
    expect(h.onComplete).not.toHaveBeenCalled();
    expect(h.globals.setConfirmation).toHaveBeenCalledWith(null);
    expect(h.globals.setError).toHaveBeenCalledTimes(1);
    expect(h.globals.pending.current).toBeNull();
  });
});

it.each([0, Number.MAX_SAFE_INTEGER])("accepts safe episode count %s", async (episodesRemoved) => {
  await withObserver(async (h) => {
    h.api.mockImplementation(async (url, init) =>
      (init as RequestInit | undefined)?.method === "DELETE"
        ? { ...ack, episodesRemoved }
        : reply(url, init)
    );
    await h.mutate();
    expect(h.onComplete).toHaveBeenCalledTimes(1);
  });
});

it.each(revocations.filter(([name]) => name !== "offline"))(
  "holds late valid ACK after %s",
  async (_name, revoke) => {
    await withObserver(async (h) => {
      const hold = deferred<unknown>();
      const entered = deferred<void>();
      h.api.mockImplementation(async (url, init) => {
        if ((init as RequestInit | undefined)?.method === "DELETE") {
          entered.resolve();
          return hold.promise;
        }
        return reply(url, init);
      });
      const result = h.mutate();
      let newer: Ticket | null = null;
      try {
        await entered.promise;
        revoke(h.globals);
        newer = h.globals.pending.current !== h.ticket ? h.globals.pending.current : null;
      } finally {
        hold.resolve(ack);
      }
      expect(await result).toBe(h.ticket);
      expect(h.deletes()).toBe(1);
      expect(h.onComplete).not.toHaveBeenCalled();
      expect(h.globals.setError).not.toHaveBeenCalled();
      if (newer) {
        expect(h.globals.pending.current).toBe(newer);
        expect(h.globals.setSending.mock.calls).toEqual([[true]]);
      }
    });
  }
);

it("does not invalidate or navigate from a late valid ACK after Cancel", async () => {
  const client = new QueryClient({ defaultOptions: { mutations: { gcTime: 0, retry: false } } });
  client.mount();
  onlineManager.setOnline(true);
  const invalidation = vi.spyOn(client, "invalidateQueries");
  let release!: (value: typeof ack) => void;
  let entered!: () => void;
  const dispatched = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const response = new Promise<typeof ack>((resolve) => {
    release = resolve;
  });
  const api = vi.fn(async (url: unknown, init?: unknown) => {
    if ((init as RequestInit | undefined)?.method === "DELETE") {
      entered();
      return response;
    }
    if (url === "/auth/session") return { user: { id: "actor", role: "admin" } };
    if (url === "/operations/observe") return { observe: false };
    return { show: { identityId: "show" } };
  });
  const f = fixture(client, api);
  const observer = new MutationObserver(client, f.options);
  const unsubscribe = observer.subscribe(() => {});
  const pending = observer.mutate(f.ticket);
  void pending.catch(() => {});
  try {
    await dispatched;
    f.cancel();
    release(ack);
    await pending;
    expect({
      invalidations: invalidation.mock.calls.length,
      navigations: f.navigate.mock.calls.length,
      completions: f.onComplete.mock.calls.length,
    }).toEqual({ invalidations: 0, navigations: 0, completions: 0 });
  } finally {
    release(ack);
    await pending.catch(() => {});
    unsubscribe();
    invalidation.mockRestore();
    client.unmount();
    client.clear();
  }
});

it.each([
  null,
  {},
  { episode: null },
  { episode: {} },
  { episode: { ...episodeDetail.episode, identityId: "different-episode" } },
  { episode: { ...episodeDetail.episode, showIdentityId: "different-show" } },
  { episode: { ...episodeDetail.episode, fileAssetId: "replacement-file" } },
  { episode: { ...episodeDetail.episode, fileAssetId: null } },
  { episode: { ...episodeDetail.episode, fileAssetId: 42 } },
])("recycle refuses missing, malformed or changed fresh episode %j", async (value) => {
  await withObserver(async (h) => {
    h.api.mockImplementation(async (url, init) =>
      url === "/podcasts/show/episodes/episode" ? value : reply(url, init)
    );
    await expect(h.mutate()).rejects.toThrow("authority changed");
    expect(h.deletes()).toBe(0);
    expect(h.onComplete).not.toHaveBeenCalled();
    expect(h.globals.setSending).not.toHaveBeenCalledWith(true);
    expect(h.globals.setError).toHaveBeenCalledTimes(1);
  }, "recycle");
});

it("recycle refuses a failed episode GET without retry or DELETE", async () => {
  await withObserver(async (h) => {
    h.api.mockImplementation(async (url, init) => {
      if (url === "/podcasts/show/episodes/episode") throw new Error("503 episode unavailable");
      return reply(url, init);
    });
    await expect(h.mutate()).rejects.toThrow("503");
    expect(
      h.api.mock.calls.filter(([url]) => url === "/podcasts/show/episodes/episode")
    ).toHaveLength(1);
    expect(h.deletes()).toBe(0);
    expect(h.onComplete).not.toHaveBeenCalled();
  }, "recycle");
});

it("recycle sends exactly the frozen opaque file witness and accepts one tombstone ACK", async () => {
  await withObserver(async (h) => {
    expect(h.options.networkMode).toBe("always");
    expect(h.options.retry).toBe(false);
    expect(await h.mutate()).toBe(h.ticket);
    expect(h.api.mock.calls.map(([url]) => url)).toEqual([
      "/auth/session",
      "/operations/observe",
      "/podcasts/show?limit=1",
      "/podcasts/show/episodes/episode",
      "/podcasts/show/episodes/episode/file",
    ]);
    const deletion = h.api.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === "DELETE"
    )!;
    expect(deletion).toEqual([
      "/podcasts/show/episodes/episode/file",
      { method: "DELETE", body: JSON.stringify({ expectedFileAssetId: h.ticket.fileAssetId }) },
    ]);
    expect(h.deletes()).toBe(1);
    expect(h.onComplete).toHaveBeenCalledTimes(1);
    expect(h.globals.setConfirmation).toHaveBeenCalledWith(null);
    expect(h.globals.pending.current).toBeNull();
    expect(h.globals.setSending.mock.calls).toEqual([[true], [false]]);
  }, "recycle");
});

it.each([
  null,
  {},
  { ...recycleAck, removed: "true" },
  { ...recycleAck, removed: false },
  { ...recycleAck, tombstoneId: null },
  { ...recycleAck, tombstoneId: "" },
  { ...recycleAck, tombstoneId: 42 },
  { ...recycleAck, tombstoneId: "x".repeat(201) },
])("recycle holds malformed removed/tombstone acknowledgement %j", async (value) => {
  await withObserver(async (h) => {
    h.api.mockImplementation(async (url, init) =>
      (init as RequestInit | undefined)?.method === "DELETE" ? value : reply(url, init)
    );
    await expect(h.mutate()).rejects.toThrow("Recycle acknowledgement");
    expect(h.deletes()).toBe(1);
    expect(h.onComplete).not.toHaveBeenCalled();
    expect(h.globals.setConfirmation).toHaveBeenCalledWith(null);
    expect(h.globals.setError).toHaveBeenCalledTimes(1);
    expect(h.globals.pending.current).toBeNull();
  }, "recycle");
});

it("recycle keeps a server refusal visible rather than accepting it as removal", async () => {
  await withObserver(async (h) => {
    h.api.mockImplementation(async (url, init) =>
      (init as RequestInit | undefined)?.method === "DELETE"
        ? { removed: false, reason: "safe mode; plan only" }
        : reply(url, init)
    );
    await expect(h.mutate()).rejects.toThrow("safe mode; plan only");
    expect(h.onComplete).not.toHaveBeenCalled();
    expect(h.globals.setError).toHaveBeenCalledWith({
      epoch: h.ticket.epoch,
      message: "safe mode; plan only",
    });
    expect(h.deletes()).toBe(1);
  }, "recycle");
});

it("recycle never retries an unavailable DELETE after reconnect", async () => {
  await withObserver(async (h) => {
    h.api.mockImplementation(async (url, init) => {
      if ((init as RequestInit | undefined)?.method === "DELETE")
        throw new Error("503 acknowledgement lost");
      return reply(url, init);
    });
    await expect(h.mutate()).rejects.toThrow("503");
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    await tick();
    expect(h.deletes()).toBe(1);
    expect(h.onComplete).not.toHaveBeenCalled();
    expect(h.globals.setConfirmation).toHaveBeenCalledWith(null);
    expect(h.globals.pending.current).toBeNull();
  }, "recycle");
});

const recycleRevocations = [
  [
    "file replacement",
    (g: ReturnType<typeof fixture>["globals"]) => {
      g.current.current.fileAssetId = "replacement-file";
    },
  ],
  [
    "episode replacement",
    (g: ReturnType<typeof fixture>["globals"]) => {
      g.current.current.episodeId = "different-episode";
    },
  ],
  [
    "file ABA",
    (g: ReturnType<typeof fixture>["globals"]) => {
      g.current.current.fileAssetId = "replacement-file";
      g.epoch.current += 1;
      g.current.current.fileAssetId = "reviewed-file";
      g.epoch.current += 1;
    },
  ],
  [
    "episode ABA",
    (g: ReturnType<typeof fixture>["globals"]) => {
      g.current.current.episodeId = "different-episode";
      g.epoch.current += 1;
      g.current.current.episodeId = "episode";
      g.epoch.current += 1;
    },
  ],
  [
    "Cancel",
    (g: ReturnType<typeof fixture>["globals"]) => {
      // Use the actual production Cancel callback, which retains ownership until settlement.
      production(g).cancel();
    },
  ],
  [
    "different pending ticket",
    (g: ReturnType<typeof fixture>["globals"]) => {
      g.pending.current = Object.freeze({ ...g.pending.current! });
    },
  ],
] as const;

it.each(recycleRevocations)(
  "recycle blocks %s during a pending fresh episode read",
  async (_name, revoke) => {
    await withObserver(async (h) => {
      const hold = deferred<unknown>();
      const entered = deferred<void>();
      h.api.mockImplementation(async (url, init) => {
        if (url === "/podcasts/show/episodes/episode") {
          entered.resolve();
          return hold.promise;
        }
        return reply(url, init);
      });
      const result = h.mutate();
      try {
        await entered.promise;
        revoke(h.globals);
      } finally {
        hold.resolve(episodeDetail);
      }
      await expect(result).rejects.toThrow();
      expect(h.deletes()).toBe(0);
      expect(h.onComplete).not.toHaveBeenCalled();
    }, "recycle");
  }
);

it.each(["startup", "DELETE pending"])(
  "blocks second same-scope responsive widget Begin/Submit at %s",
  async (stage) => {
    const client = new QueryClient({ defaultOptions: { mutations: { gcTime: 0, retry: false } } });
    const previousOnline = onlineManager.isOnline();
    const hold = deferred<unknown>();
    const entered = deferred<void>();
    const api = vi.fn(async (url: unknown, init?: unknown) => {
      if ((init as RequestInit | undefined)?.method === "DELETE") {
        entered.resolve();
        return hold.promise;
      }
      return reply(url, init);
    });
    client.mount();
    onlineManager.setOnline(true);
    const desktop = fixture(client, api, "recycle");
    const mobile = fixture(client, api, "recycle");
    const observers = [desktop, mobile].map((f) => new MutationObserver(client, f.options));
    const subscriptions = observers.map((observer) => observer.subscribe(() => {}));
    const results: Promise<unknown>[] = [];
    [desktop, mobile].forEach((f, index) => {
      f.globals.pending.current = null;
      f.globals.removal.mutate.mockImplementation((ticket: Ticket) => {
        const result = observers[index]!.mutate(ticket);
        void result.catch(() => {});
        results.push(result);
      });
    });
    try {
      desktop.submit!();
      if (stage === "DELETE pending") await entered.promise;
      expect(client.isMutating({ mutationKey: desktop.globals.resourceKey })).toBe(1);
      expect(desktop.options.mutationKey).toEqual(desktop.globals.resourceKey);
      expect(mobile.options.mutationKey).toEqual(desktop.options.mutationKey);
      mobile.begin!();
      mobile.submit!();
      expect(mobile.globals.setConfirmation).not.toHaveBeenCalled();
      expect(mobile.globals.removal.mutate).not.toHaveBeenCalled();
      expect(mobile.globals.pending.current).toBeNull();
      await tick();
      hold.resolve(recycleAck);
      await Promise.allSettled(results);
      expect(
        api.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "DELETE")
      ).toHaveLength(1);
      expect(client.isMutating({ mutationKey: desktop.globals.resourceKey })).toBe(0);
      mobile.begin!();
      expect(mobile.globals.setConfirmation).toHaveBeenCalledTimes(1);
    } finally {
      hold.resolve(recycleAck);
      await Promise.allSettled(results);
      subscriptions.forEach((unsubscribe) => unsubscribe());
      client.unmount();
      client.clear();
      onlineManager.setOnline(previousOnline);
    }
  }
);

it("permits another episode resource while the first resource lease remains pending", async () => {
  const client = new QueryClient({ defaultOptions: { mutations: { gcTime: 0, retry: false } } });
  const previousOnline = onlineManager.isOnline();
  const hold = deferred<unknown>();
  const entered = deferred<void>();
  const api = vi.fn(async (url: unknown, init?: unknown) => {
    if (
      url === "/podcasts/show/episodes/episode/file" &&
      (init as RequestInit | undefined)?.method === "DELETE"
    ) {
      entered.resolve();
      return hold.promise;
    }
    if (url === "/podcasts/show/episodes/other-episode")
      return {
        episode: { identityId: "other-episode", showIdentityId: "show", fileAssetId: "other-file" },
      };
    return reply(url, init);
  });
  client.mount();
  onlineManager.setOnline(true);
  const first = fixture(client, api, "recycle");
  const other = fixture(client, api, "recycle", {
    episodeId: "other-episode",
    fileAssetId: "other-file",
  });
  const observers = [first, other].map((f) => new MutationObserver(client, f.options));
  const subscriptions = observers.map((observer) => observer.subscribe(() => {}));
  const results: Promise<unknown>[] = [];
  [first, other].forEach((f, index) => {
    f.globals.pending.current = null;
    f.globals.removal.mutate.mockImplementation((ticket: Ticket) => {
      const result = observers[index]!.mutate(ticket);
      void result.catch(() => {});
      results.push(result);
    });
  });
  try {
    first.submit!();
    await entered.promise;
    expect(client.isMutating({ mutationKey: first.globals.resourceKey })).toBe(1);
    expect(client.isMutating({ mutationKey: other.globals.resourceKey })).toBe(0);
    other.begin!();
    expect(other.globals.setConfirmation).toHaveBeenCalledTimes(1);
    other.submit!();
    expect(other.globals.removal.mutate).toHaveBeenCalledTimes(1);
    await results[1];
    expect(other.onComplete).toHaveBeenCalledTimes(1);
    expect(first.onComplete).not.toHaveBeenCalled();
    expect(client.isMutating({ mutationKey: first.globals.resourceKey })).toBe(1);
    expect(client.isMutating({ mutationKey: other.globals.resourceKey })).toBe(0);
    hold.resolve(recycleAck);
    await results[0];
    expect(first.onComplete).toHaveBeenCalledTimes(1);
    expect(
      api.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "DELETE")
    ).toHaveLength(2);
    expect(client.isMutating()).toBe(0);
  } finally {
    hold.resolve(recycleAck);
    await Promise.allSettled(results);
    subscriptions.forEach((unsubscribe) => unsubscribe());
    client.unmount();
    client.clear();
    onlineManager.setOnline(previousOnline);
  }
});

it.each(recycleRevocations)("recycle holds late valid ACK after %s", async (_name, revoke) => {
  await withObserver(async (h) => {
    const hold = deferred<unknown>();
    const entered = deferred<void>();
    h.api.mockImplementation(async (url, init) => {
      if ((init as RequestInit | undefined)?.method === "DELETE") {
        entered.resolve();
        return hold.promise;
      }
      return reply(url, init);
    });
    const result = h.mutate();
    let newer: Ticket | null = null;
    try {
      await entered.promise;
      revoke(h.globals);
      newer = h.globals.pending.current !== h.ticket ? h.globals.pending.current : null;
    } finally {
      hold.resolve(recycleAck);
    }
    expect(await result).toBe(h.ticket);
    expect(h.deletes()).toBe(1);
    expect(h.onComplete).not.toHaveBeenCalled();
    if (newer) {
      expect(h.globals.pending.current).toBe(newer);
      expect(h.globals.setSending.mock.calls).toEqual([[true]]);
    }
  }, "recycle");
});
