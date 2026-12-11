import { readFileSync } from "node:fs";
import { runInNewContext as runInVm } from "node:vm";
import { t } from "../i18n/messages.js";

// Production snippets evaluated here call the catalog (audit W13); English is the test locale.
const runInNewContext = (code: string, context: Record<string, unknown> = {}, ...rest: unknown[]) =>
  runInVm(code, Object.assign(context, { t: context.t ?? t, tr: context.tr ?? t }), ...(rest as []));
import ts from "typescript";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  MutationObserver,
  onlineManager,
  QueryClient,
  QueryClientProvider,
  QueryObserver,
  type MutationObserverOptions,
} from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { PreviewRename, renamePreviewPath, type RenamePreviewResult } from "./PreviewRename.js";
import { createAppQueryClient } from "../lib/query-client.js";
import { libraryMetadataRefreshTargets } from "../lib/edit-library-metadata.js";
import {
  buildRenameApplyPayload,
  canReviewRenameRow,
  canRunRenameMutation,
  isRenameReviewCurrent,
  parseMusicRenameQueued,
  renameReviewPath,
  type RenameReviewResult,
} from "../lib/rename-actions.js";

function render(resourceRef: string, response: RenamePreviewResult): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["rename-preview", resourceRef], response);
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(PreviewRename, { resourceRef, title: "Example" })
    )
  );
}

describe("PreviewRename", () => {
  it("uses an encoded resource-scoped read-only endpoint", () => {
    expect(renamePreviewPath("series:abc")).toBe(
      "/library/rename-preview?resourceRef=series%3Aabc"
    );
  });

  it("keeps the preview entry point compact before the dialog is opened", () => {
    const html = render("movie:abc", {
      resourceRef: "movie:abc",
      previewOnly: true,
      totalFiles: 0,
      rows: [],
      truncated: false,
    });
    expect(html).toContain("Preview Rename");
    expect(html).not.toContain("Applying renames");
  });
});

interface ApplyTicket {
  resourceRef: string;
  fileAssetId: string;
  previewUpdatedAt: number;
  token: string;
  reviewed: RenameReviewResult;
  actorId: string;
  epoch: number;
  connectivity: number;
  planId?: string;
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 10));
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function productionApply(
  globals: Record<string, unknown>,
  mutationName: "apply" | "recover" | "cancel" = "apply"
) {
  const source = ts.createSourceFile(
    "PreviewRename.tsx",
    readFileSync(new URL("./PreviewRename.tsx", import.meta.url), "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  const declarations = new Map<string, ts.Expression | ts.FunctionDeclaration>();
  let options: ts.Expression | undefined;
  let connectionEffect: ts.Expression | undefined;
  let checkbox: ts.Expression | undefined;
  let click: ts.Expression | undefined;
  let authorityGuard: ts.IfStatement | undefined;
  const visit = (node: ts.Node): void => {
    if (
      ts.isIfStatement(node) &&
      node.expression.getText(source).includes("applyAuthority.current")
    )
      authorityGuard = node;
    if (ts.isJsxAttribute(node) && node.initializer && ts.isJsxExpression(node.initializer)) {
      const expression = node.initializer.expression;
      if (
        node.name.getText(source) === "onChange" &&
        expression?.getText(source).includes("confirmedIntent.current")
      )
        checkbox = expression;
      if (
        node.name.getText(source) === "onClick" &&
        (expression?.getText(source).includes(`${mutationName}.mutate(variables)`) ||
          (mutationName === "cancel" &&
            expression?.getText(source).includes("cancel.mutate(scope)")))
      )
        click = expression;
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "useLayoutEffect" &&
      node.arguments[0]?.getText(source).includes("onlineManager.subscribe")
    )
      connectionEffect = node.arguments[0];
    if (ts.isFunctionDeclaration(node) && node.name) declarations.set(node.name.text, node);
    if (ts.isVariableDeclaration(node) && node.initializer) {
      declarations.set(node.name.getText(source), node.initializer);
      if (node.name.getText(source) === mutationName && ts.isCallExpression(node.initializer))
        options = node.initializer.arguments[0];
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!options || !checkbox || !click || !authorityGuard)
    throw new Error("Production Apply options or intent controls missing");
  const authorityGuardText = authorityGuard.getText(source);
  const context: Record<string, unknown> = {
    Error,
    structuredClone,
    onlineManager,
    buildRenameApplyPayload,
    canReviewRenameRow,
    canRunRenameMutation,
    isRenameReviewCurrent,
    parseMusicRenameQueued,
    renameReviewPath,
    libraryMetadataRefreshTargets,
    ...globals,
  };
  const evaluate = (node: ts.Expression | ts.FunctionDeclaration) =>
    runInNewContext(
      ts.transpile(`(${node.getText(source)})`, { target: ts.ScriptTarget.ES2022 }),
      context
    );
  for (const name of [
    "parentCurrent",
    "isCurrentScope",
    "isCurrentApplyScope",
    "isCurrentOperationScope",
    "isCurrentResultScope",
    "verifyMutationAccess",
    "refreshMusic",
    "isCurrentApplyIntent",
    "confirmationCurrent",
  ]) {
    const node = declarations.get(name);
    if (!node) throw new Error(`Production helper ${name} missing`);
    Object.assign(context, { [name]: evaluate(node) });
  }
  const expression = (name: string) => {
    const node = declarations.get(name);
    if (!node) throw new Error(`Production expression ${name} missing`);
    return evaluate(node);
  };
  const renderIntent = () => {
    const view = globals.viewRef as { current: { open: boolean; resourceRef: string } };
    context.open = view.current.open;
    context.resourceRef = view.current.resourceRef;
    context.semantics = expression("semantics");
    context.canMutate = expression("canMutate");
    context.authorityScope = expression("authorityScope");
    if (!context.applyAuthority)
      context.applyAuthority = evaluate(declarations.get("applyAuthority")!);
    runInNewContext(ts.transpile(authorityGuardText), context);
    context.reviewConfirmationKey = expression("reviewConfirmationKey");
    context.confirmed = expression("confirmed");
    return context.confirmed as boolean;
  };
  return {
    cleanup: connectionEffect ? (evaluate(connectionEffect) as () => () => void)() : () => {},
    options: evaluate(options) as MutationObserverOptions<
      { planId: string; jobId: string },
      Error,
      ApplyTicket
    >,
    close: evaluate(declarations.get("close")!) as () => void,
    renderIntent,
    checkbox: evaluate(checkbox) as (event: { currentTarget: { checked: boolean } }) => void,
    click: evaluate(click) as () => void,
    setConfirmedKey: (key: string | null) => {
      context.confirmedReviewKey = key;
    },
  };
}

async function withApplyObserver(
  check: (h: {
    client: QueryClient;
    state: { actorId: string; observe: boolean };
    transport: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>>;
    ticket: ApplyTicket;
    view: {
      current: {
        open: boolean;
        resourceRef: string;
        previewUpdatedAt: number;
        previewFetching: boolean;
        detailReady: () => boolean;
      };
    };
    reviewStarted: ReturnType<typeof deferred<void>>;
    holdReview: ReturnType<typeof deferred<unknown>>;
    mutate: () => Promise<unknown>;
    close: () => void;
    isPaused: () => boolean;
    posts: () => number;
    confirm: () => void;
    click: () => void;
    renderIntent: () => boolean;
    unmount: () => void;
    drain: () => Promise<void>;
    postStarted: ReturnType<typeof deferred<void>>;
    holdPost: () => void;
    releasePost: () => void;
    accessStarted: ReturnType<typeof deferred<void>>;
    holdAccess: () => void;
    releaseAccess: () => void;
    setCancelAck: (acknowledgment: unknown) => void;
    setFeedback: ReturnType<typeof vi.fn>;
    setJob: ReturnType<typeof vi.fn>;
    pending: { current: ApplyTicket | null };
    submitted: { current: boolean };
    settle: (ticket: ApplyTicket) => void;
  }) => Promise<void>,
  mutationName: "apply" | "recover" | "cancel" = "apply"
) {
  const client = createAppQueryClient();
  const wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  client.mount();
  const state = { actorId: "actor-a", observe: false };
  const resourceRef = "album:fixture-album";
  const row = {
    fileAssetId: "fixture-file",
    currentPath: "/fixture/old.mp3",
    proposedPath: "/fixture/new.mp3",
    status: "ready" as const,
  };
  const reviewed: RenameReviewResult = {
    resourceRef,
    fileAssetId: row.fileAssetId,
    token: "b".repeat(64),
    row,
    files: [
      {
        sourcePath: row.currentPath,
        targetPath: row.proposedPath,
        sha256: "a".repeat(64),
        sizeBytes: 24,
      },
    ],
  };
  const ticket: ApplyTicket = Object.freeze({
    resourceRef,
    fileAssetId: row.fileAssetId,
    previewUpdatedAt: 42,
    token: reviewed.token,
    reviewed,
    actorId: state.actorId,
    epoch: 1,
    connectivity: 1,
    ...(mutationName !== "apply" ? { planId: `rename-${reviewed.token}` } : {}),
  });
  client.setQueryData(
    ["rename-preview", resourceRef],
    {
      resourceRef,
      previewOnly: true,
      totalFiles: 1,
      truncated: false,
      rows: [row],
    },
    { updatedAt: 42 }
  );
  const reviewStarted = deferred<void>();
  const holdReview = deferred<unknown>();
  const postStarted = deferred<void>();
  const postReleased = deferred<void>();
  const accessStarted = deferred<void>();
  const accessReleased = deferred<void>();
  let heldAccess = false;
  let cancelAck: unknown = { planId: `rename-${reviewed.token}`, status: "cancelled" };
  let heldPost = false;
  let held = false;
  const transport = vi.fn(async (url: string, init?: RequestInit): Promise<unknown> => {
    if (url === "/auth/session") {
      accessStarted.resolve();
      if (heldAccess) await accessReleased.promise;
      return { user: { id: state.actorId, role: "admin" } };
    }
    if (url === "/operations/observe") return { observe: state.observe };
    if (url === "/operations/mode")
      return { semantics: { mode: "normal", allowsDestructive: true } };
    if (url === renameReviewPath(resourceRef, row.fileAssetId)) {
      reviewStarted.resolve();
      return held ? holdReview.promise : reviewed;
    }
    if (
      (url === "/library/rename-apply" ||
        url === "/library/rename-recover" ||
        url === "/library/rename-cancel") &&
      init?.method === "POST"
    ) {
      postStarted.resolve();
      if (heldPost) await postReleased.promise;
      if (url === "/library/rename-cancel") return cancelAck;
      return { planId: `rename-${reviewed.token}`, jobId: "00000000-0000-4000-8000-000000000001" };
    }
    throw new Error(`Unexpected fixture request ${url}`);
  });
  const sessionObserver = new QueryObserver(client, {
    queryKey: ["session"],
    queryFn: () => transport("/auth/session"),
    staleTime: Infinity,
    retry: false,
    initialData: { user: { id: state.actorId, role: "admin" } },
  });
  const observeObserver = new QueryObserver(client, {
    queryKey: ["operations-observe"],
    queryFn: () => transport("/operations/observe"),
    staleTime: Infinity,
    retry: false,
    initialData: { observe: false },
  });
  const modeObserver = new QueryObserver(client, {
    queryKey: ["ops-mode"],
    queryFn: () => transport("/operations/mode"),
    staleTime: Infinity,
    retry: false,
    initialData: { semantics: { mode: "normal", allowsDestructive: true } },
  });
  const subscriptions = [sessionObserver, observeObserver, modeObserver].map((observer) =>
    observer.subscribe(() => {})
  );
  const view = {
    current: {
      open: true,
      resourceRef,
      previewUpdatedAt: 42,
      previewFetching: false,
      detailReady: () => true,
      get actorId() {
        return (sessionObserver.getCurrentResult().data as { user: { id: string } } | undefined)
          ?.user.id;
      },
    },
  };
  const results: Promise<unknown>[] = [];
  const startMutation = (variables: ApplyTicket) => {
    held = true;
    const result = observer.mutate(variables);
    void result.catch(() => {});
    results.push(result);
    return result;
  };
  const pending: { current: ApplyTicket | null } = { current: null };
  const submitted = { current: false };
  const globals = {
    music: true,
    useRef: (value: unknown) => ({ current: value }),
    selectedReview: reviewed,
    selectedRow: row,
    currentPreview: client.getQueryData(["rename-preview", resourceRef]),
    preview: { dataUpdatedAt: 42 },
    confirmedReviewKey: null,
    scope: ticket,
    actionsBusy: false,
    session: {
      get data() {
        return sessionObserver.getCurrentResult().data;
      },
      get isSuccess() {
        return sessionObserver.getCurrentResult().isSuccess;
      },
      get isFetching() {
        return sessionObserver.getCurrentResult().isFetching;
      },
      get isError() {
        return sessionObserver.getCurrentResult().isError;
      },
      refetch: () => sessionObserver.refetch(),
    },
    observe: {
      get data() {
        return observeObserver.getCurrentResult().data;
      },
      get isSuccess() {
        return observeObserver.getCurrentResult().isSuccess;
      },
      get isFetching() {
        return observeObserver.getCurrentResult().isFetching;
      },
      refetch: () => observeObserver.refetch(),
    },
    mode: {
      get data() {
        return modeObserver.getCurrentResult().data;
      },
      get isSuccess() {
        return modeObserver.getCurrentResult().isSuccess;
      },
      get isFetching() {
        return modeObserver.getCurrentResult().isFetching;
      },
      refetch: () => modeObserver.refetch(),
    },
    api: transport,
    queryClient: client,
    viewRef: view,
    applyEpoch: { current: 1 },
    connectivity: { current: 1 },
    pendingApply: pending,
    applySubmitted: submitted,
    confirmedIntent: { current: null },
    apply: {
      get isPending() {
        return mutationName === "apply" && observer.getCurrentResult().isPending;
      },
      mutate: startMutation,
    },
    recover: {
      get isPending() {
        return mutationName === "recover" && observer.getCurrentResult().isPending;
      },
      mutate: startMutation,
    },
    resume: { isPending: false },
    cancel: {
      get isPending() {
        return mutationName === "cancel" && observer.getCurrentResult().isPending;
      },
      mutate: startMutation,
    },
    batchBusy: false,
    setOpen: (value: boolean) => {
      view.current.open = value;
    },
    setSelection: vi.fn(),
    setConfirmedReviewKey: vi.fn((key: string | null) => production.setConfirmedKey(key)),
    setConfirmedResumePlanKey: vi.fn(),
    setFeedback: vi.fn(),
    setJob: vi.fn(),
    setBatchResource: vi.fn(),
    setOrganizeResource: vi.fn(),
    onClose: vi.fn(),
  };
  const production = productionApply(globals, mutationName);
  const observer = new MutationObserver(client, production.options);
  production.renderIntent();
  const unsubscribe = observer.subscribe(() => {});
  try {
    await check({
      client,
      state,
      transport,
      ticket,
      view,
      reviewStarted,
      holdReview,
      mutate: () => startMutation(ticket),
      close: production.close,
      isPaused: () => observer.getCurrentResult().isPaused,
      posts: () => transport.mock.calls.filter(([, init]) => init?.method === "POST").length,
      confirm: () => {
        production.checkbox({ currentTarget: { checked: true } });
        production.renderIntent();
      },
      click: production.click,
      renderIntent: production.renderIntent,
      unmount: production.cleanup,
      drain: async () => {
        await Promise.allSettled(results);
      },
      postStarted,
      holdPost: () => {
        heldPost = true;
      },
      releasePost: () => postReleased.resolve(),
      accessStarted,
      holdAccess: () => {
        heldAccess = true;
      },
      releaseAccess: () => accessReleased.resolve(),
      setCancelAck: (acknowledgment) => {
        cancelAck = acknowledgment;
      },
      setFeedback: globals.setFeedback,
      setJob: globals.setJob,
      pending,
      submitted,
      settle: (variables) => {
        production.options.onSettled!(undefined, null, variables, undefined, {
          client,
          meta: undefined,
        });
      },
    });
  } finally {
    holdReview.resolve(reviewed);
    postReleased.resolve();
    accessReleased.resolve();
    onlineManager.setOnline(true);
    await Promise.allSettled(results);
    production.cleanup();
    unsubscribe();
    subscriptions.forEach((stop) => stop());
    client.unmount();
    client.clear();
    onlineManager.setOnline(wasOnline);
  }
}

describe("Music individual Apply intent", () => {
  it("claims the actual click synchronously and submits only once on a same-turn double click", async () => {
    await withApplyObserver(async (h) => {
      h.confirm();
      expect(h.renderIntent()).toBe(true);
      h.click();
      const owned = h.pending.current;
      expect(owned).not.toBeNull();
      expect(owned?.reviewed).not.toBe(h.ticket.reviewed);
      h.click();
      expect(h.pending.current).toBe(owned);
      h.holdReview.resolve(h.ticket.reviewed);
      await h.drain();
      expect(h.posts()).toBe(1);
      expect(h.pending.current).toBeNull();
    });
  });

  it("cannot revive the actual checkbox confirmation on reconnect before another render", async () => {
    await withApplyObserver(async (h) => {
      h.confirm();
      expect(h.renderIntent()).toBe(true);
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      h.click();
      expect(h.pending.current).toBeNull();
      expect(h.renderIntent()).toBe(false);
      await h.drain();
      expect(h.posts()).toBe(0);
    });
  });

  it("revokes confirmation through the actual render-time authority guard on actor A-B-A", async () => {
    await withApplyObserver(async (h) => {
      h.confirm();
      expect(h.renderIntent()).toBe(true);
      for (const actorId of ["actor-b", "actor-a"]) {
        h.state.actorId = actorId;
        h.client.setQueryData(["session"], { user: { id: actorId, role: "admin" } });
        expect(h.renderIntent()).toBe(false);
      }
      h.click();
      expect(h.pending.current).toBeNull();
      expect(h.posts()).toBe(0);
    });
  });

  it("revokes held preflight on actual Close or connection-effect unmount without POST", async () => {
    for (const action of ["close", "unmount"] as const) {
      await withApplyObserver(async (h) => {
        h.confirm();
        h.click();
        await h.reviewStarted.promise;
        h[action]();
        expect(h.view.current.open).toBe(false);
        h.holdReview.resolve(h.ticket.reviewed);
        await h.drain();
        expect(h.posts(), action).toBe(0);
        expect(h.pending.current).toBeNull();
      });
    }
  });

  it("does not publish late ACK or settlement into another actor or resource view", async () => {
    for (const change of ["actor", "resource"] as const) {
      await withApplyObserver(async (h) => {
        h.holdPost();
        h.confirm();
        h.click();
        h.holdReview.resolve(h.ticket.reviewed);
        await h.postStarted.promise;
        if (change === "actor") {
          h.state.actorId = "actor-b";
          h.client.setQueryData(["session"], { user: { id: "actor-b", role: "admin" } });
        } else h.view.current.resourceRef = "album:sibling-album";
        h.renderIntent();
        h.setFeedback.mockClear();
        h.setJob.mockClear();
        const invalidate = vi.spyOn(h.client, "invalidateQueries");
        try {
          h.releasePost();
          await h.drain();
          expect(h.posts()).toBe(1);
          expect(h.setFeedback, change).not.toHaveBeenCalled();
          expect(h.setJob, change).not.toHaveBeenCalled();
          expect(invalidate, change).not.toHaveBeenCalled();
          expect(h.pending.current).toBeNull();
          expect(h.submitted.current).toBe(false);
        } finally {
          invalidate.mockRestore();
        }
      });
    }
  });

  it("only releases the exact pending owner in the production settled callback", async () => {
    await withApplyObserver(async (h) => {
      h.pending.current = h.ticket;
      h.submitted.current = true;
      h.settle(Object.freeze({ ...h.ticket, epoch: 0 }));
      expect(h.pending.current).toBe(h.ticket);
      expect(h.submitted.current).toBe(true);
      h.settle(h.ticket);
      expect(h.pending.current).toBeNull();
      expect(h.submitted.current).toBe(false);
    });
  });

  it("does not pause or replay offline Apply after reconnect and permits closing", async () => {
    await withApplyObserver(async (h) => {
      onlineManager.setOnline(false);
      const result = h.mutate();
      await tick();
      const paused = h.isPaused();
      h.close();
      const closed = !h.view.current.open;
      h.holdReview.resolve(h.ticket.reviewed);
      onlineManager.setOnline(true);
      await result.catch(() => {});
      expect({ paused, closed, posts: h.posts() }).toEqual({
        paused: false,
        closed: true,
        posts: 0,
      });
    });
  });

  it("does not adopt another actor after submission but before callback startup", async () => {
    await withApplyObserver(async (h) => {
      onlineManager.setOnline(false);
      const result = h.mutate();
      await tick();
      h.state.actorId = "actor-b";
      h.client.setQueryData(["session"], { user: { id: "actor-b", role: "admin" } });
      h.holdReview.resolve(h.ticket.reviewed);
      onlineManager.setOnline(true);
      await result.catch(() => {});
      expect(h.posts()).toBe(0);
    });
  });

  it("revokes connectivity ABA while the fresh review is pending", async () => {
    await withApplyObserver(async (h) => {
      const result = h.mutate();
      try {
        await h.reviewStarted.promise;
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
      } finally {
        h.holdReview.resolve(h.ticket.reviewed);
      }
      await result.catch(() => {});
      expect(h.posts()).toBe(0);
    });
  });

  it("keeps the existing fresh actor rejection during review", async () => {
    await withApplyObserver(async (h) => {
      const result = h.mutate();
      try {
        await h.reviewStarted.promise;
        h.state.actorId = "actor-b";
      } finally {
        h.holdReview.resolve(h.ticket.reviewed);
      }
      await expect(result).rejects.toThrow("verified administrator");
      expect(h.posts()).toBe(0);
    });
  });

  it("keeps the existing fresh Observe rejection", async () => {
    await withApplyObserver(async (h) => {
      h.state.observe = true;
      h.holdReview.resolve(h.ticket.reviewed);
      await expect(h.mutate()).rejects.toThrow("verified administrator");
      expect(h.posts()).toBe(0);
    });
  });

  it("submits one valid current review with unchanged v1 payload and verified ACK", async () => {
    await withApplyObserver(async (h) => {
      h.holdReview.resolve(h.ticket.reviewed);
      expect(await h.mutate()).toMatchObject({ planId: `rename-${h.ticket.token}` });
      expect(h.posts()).toBe(1);
      const post = h.transport.mock.calls.find(([, init]) => init?.method === "POST")!;
      expect(JSON.parse(post[1]!.body as string)).toEqual({
        resourceRef: h.ticket.resourceRef,
        fileAssetId: h.ticket.fileAssetId,
        token: h.ticket.token,
      });
    });
  });
});

describe("Music metadata recovery intent", () => {
  it("claims the recovery click synchronously before observer startup", async () => {
    await withApplyObserver(async (h) => {
      h.click();
      const owned = h.pending.current;
      expect(owned).not.toBeNull();
      h.click();
      expect(h.pending.current).toBe(owned);
      await h.drain();
      expect(h.posts()).toBe(1);
      expect(h.pending.current).toBeNull();
    }, "recover");
  });

  it("revokes a clicked recovery on connectivity ABA before callback startup", async () => {
    await withApplyObserver(async (h) => {
      h.click();
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      await h.drain();
      expect(h.posts()).toBe(0);
      expect(h.pending.current).toBeNull();
    }, "recover");
  });

  it.each(["actor", "resource"] as const)(
    "holds late recovery ACK after %s changes",
    async (change) => {
      await withApplyObserver(async (h) => {
        h.holdPost();
        h.click();
        await h.postStarted.promise;
        if (change === "actor") {
          h.state.actorId = "actor-b";
          h.client.setQueryData(["session"], { user: { id: "actor-b", role: "admin" } });
        } else h.view.current.resourceRef = "album:sibling-album";
        h.renderIntent();
        h.setFeedback.mockClear();
        h.setJob.mockClear();
        const invalidate = vi.spyOn(h.client, "invalidateQueries");
        try {
          h.releasePost();
          await h.drain();
          expect(h.posts()).toBe(1);
          expect(h.setFeedback).not.toHaveBeenCalled();
          expect(h.setJob).not.toHaveBeenCalled();
          expect(invalidate).not.toHaveBeenCalled();
          expect(h.pending.current).toBeNull();
        } finally {
          invalidate.mockRestore();
        }
      }, "recover");
    }
  );

  it("does not pause or replay offline recovery after Close and reconnect", async () => {
    await withApplyObserver(async (h) => {
      onlineManager.setOnline(false);
      const result = h.mutate();
      await tick();
      const paused = h.isPaused();
      h.close();
      const closed = !h.view.current.open;
      onlineManager.setOnline(true);
      await result.catch(() => {});
      expect(h.transport.mock.calls.some(([url]) => url === "/library/rename-resume")).toBe(false);
      expect({ paused, closed, posts: h.posts() }).toEqual({
        paused: false,
        closed: true,
        posts: 0,
      });
    }, "recover");
  });

  it("rejects a different actor before the recovery callback starts", async () => {
    await withApplyObserver(async (h) => {
      const result = h.mutate();
      h.state.actorId = "actor-b";
      h.client.setQueryData(["session"], { user: { id: "actor-b", role: "admin" } });
      await result.catch(() => {});
      expect(h.transport.mock.calls.some(([url]) => url === "/library/rename-resume")).toBe(false);
      expect(h.posts()).toBe(0);
    }, "recover");
  });

  it("submits exactly one online metadata recovery with unchanged plan-only wire", async () => {
    await withApplyObserver(async (h) => {
      expect(await h.mutate()).toMatchObject({ planId: h.ticket.planId });
      const posts = h.transport.mock.calls.filter(([, init]) => init?.method === "POST");
      expect(posts).toHaveLength(1);
      expect(posts[0]![0]).toBe("/library/rename-recover");
      expect(JSON.parse(posts[0]![1]!.body as string)).toEqual({ planId: h.ticket.planId });
      expect(h.transport.mock.calls.some(([url]) => url === "/library/rename-resume")).toBe(false);
    }, "recover");
  });
});

describe("Music Cancel intent", () => {
  it("does not pause or replay offline Cancel after Close and reconnect", async () => {
    await withApplyObserver(async (h) => {
      onlineManager.setOnline(false);
      const result = h.mutate();
      await tick();
      const paused = h.isPaused();
      h.close();
      const closed = !h.view.current.open;
      onlineManager.setOnline(true);
      await result.catch(() => {});
      expect({ paused, closed, posts: h.posts() }).toEqual({
        paused: false,
        closed: true,
        posts: 0,
      });
    }, "cancel");
  });

  it("rejects a different actor before the Cancel callback starts", async () => {
    await withApplyObserver(async (h) => {
      h.click();
      h.state.actorId = "actor-b";
      h.client.setQueryData(["session"], { user: { id: "actor-b", role: "admin" } });
      await h.drain();
      expect(h.posts()).toBe(0);
    }, "cancel");
  });

  it("owns one immutable click synchronously and excludes another pending command", async () => {
    await withApplyObserver(async (h) => {
      h.pending.current = h.ticket;
      h.click();
      expect(h.posts()).toBe(0);
      expect(h.pending.current).toBe(h.ticket);
      h.pending.current = null;
      h.click();
      const owned = h.pending.current;
      expect(owned).not.toBeNull();
      expect(Object.isFrozen(owned)).toBe(true);
      expect(owned).toMatchObject({ actorId: "actor-a", epoch: 1, connectivity: 1 });
      h.click();
      expect(h.pending.current).toBe(owned);
      await h.drain();
      expect(h.posts()).toBe(1);
      expect(h.pending.current).toBeNull();
      expect(h.submitted.current).toBe(false);
    }, "cancel");
  });

  it("refuses offline clicks and connectivity pulses before callback startup", async () => {
    await withApplyObserver(async (h) => {
      onlineManager.setOnline(false);
      h.click();
      expect(h.pending.current).toBeNull();
      onlineManager.setOnline(true);
      h.click();
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      await h.drain();
      expect(h.posts()).toBe(0);
      expect(h.pending.current).toBeNull();
    }, "cancel");
  });

  it.each(["close", "actor-aba", "network-aba", "resource", "parent"] as const)(
    "revokes Cancel during fresh access preflight on %s",
    async (change) => {
      await withApplyObserver(async (h) => {
        h.holdAccess();
        h.click();
        await h.accessStarted.promise;
        if (change === "close") {
          h.close();
          expect(h.view.current.open).toBe(false);
        } else if (change === "actor-aba") {
          for (const actorId of ["actor-b", "actor-a"]) {
            h.state.actorId = actorId;
            h.client.setQueryData(["session"], { user: { id: actorId, role: "admin" } });
            h.renderIntent();
          }
        } else if (change === "network-aba") {
          onlineManager.setOnline(false);
          onlineManager.setOnline(true);
        } else if (change === "resource") {
          h.view.current.resourceRef = "album:sibling-album";
          h.renderIntent();
        } else h.view.current.detailReady = () => false;
        h.releaseAccess();
        await h.drain();
        expect(h.posts()).toBe(0);
        expect(h.pending.current).toBeNull();
        expect(h.submitted.current).toBe(false);
      }, "cancel");
    }
  );

  it("holds Close after POST until the verified current ACK settles", async () => {
    await withApplyObserver(async (h) => {
      h.holdPost();
      h.click();
      await h.postStarted.promise;
      expect(h.submitted.current).toBe(true);
      h.close();
      expect(h.view.current.open).toBe(true);
      h.releasePost();
      await h.drain();
      expect(h.setFeedback).toHaveBeenCalledWith(expect.objectContaining({ kind: "success" }));
      expect(h.submitted.current).toBe(false);
      h.close();
      expect(h.view.current.open).toBe(false);
    }, "cancel");
  });

  it.each(["actor", "network", "resource", "unmount"] as const)(
    "suppresses late Cancel ACK and settlement after %s revocation",
    async (change) => {
      await withApplyObserver(async (h) => {
        h.holdPost();
        h.click();
        await h.postStarted.promise;
        if (change === "actor") {
          h.state.actorId = "actor-b";
          h.client.setQueryData(["session"], { user: { id: "actor-b", role: "admin" } });
        } else if (change === "network") {
          onlineManager.setOnline(false);
          onlineManager.setOnline(true);
        } else if (change === "resource") h.view.current.resourceRef = "album:sibling-album";
        else h.unmount();
        h.renderIntent();
        h.setFeedback.mockClear();
        const invalidate = vi.spyOn(h.client, "invalidateQueries");
        try {
          h.releasePost();
          await h.drain();
          expect(h.posts()).toBe(1);
          expect(h.setFeedback).not.toHaveBeenCalled();
          expect(h.setJob).not.toHaveBeenCalled();
          expect(invalidate).not.toHaveBeenCalled();
          expect(h.pending.current).toBeNull();
          expect(h.submitted.current).toBe(false);
        } finally {
          invalidate.mockRestore();
        }
      }, "cancel");
    }
  );

  it("releases only the exact Cancel pending owner on settlement", async () => {
    await withApplyObserver(async (h) => {
      h.pending.current = h.ticket;
      h.submitted.current = true;
      h.settle(Object.freeze({ ...h.ticket, epoch: 0 }));
      expect(h.pending.current).toBe(h.ticket);
      expect(h.submitted.current).toBe(true);
      h.settle(h.ticket);
      expect(h.pending.current).toBeNull();
      expect(h.submitted.current).toBe(false);
    }, "cancel");
  });

  it.each(["actor", "network", "resource"] as const)(
    "suppresses a late failed Cancel ACK and settlement after %s revocation",
    async (change) => {
      await withApplyObserver(async (h) => {
        h.setCancelAck(null);
        h.holdPost();
        h.click();
        await h.postStarted.promise;
        if (change === "actor") {
          h.state.actorId = "actor-b";
          h.client.setQueryData(["session"], { user: { id: "actor-b", role: "admin" } });
        } else if (change === "network") {
          onlineManager.setOnline(false);
          onlineManager.setOnline(true);
        } else h.view.current.resourceRef = "album:sibling-album";
        h.renderIntent();
        h.setFeedback.mockClear();
        const invalidate = vi.spyOn(h.client, "invalidateQueries");
        try {
          h.releasePost();
          await h.drain();
          expect(h.posts()).toBe(1);
          expect(h.setFeedback).not.toHaveBeenCalled();
          expect(invalidate).not.toHaveBeenCalled();
          expect(h.pending.current).toBeNull();
          expect(h.submitted.current).toBe(false);
        } finally {
          invalidate.mockRestore();
        }
      }, "cancel");
    }
  );

  it("rejects fresh Observe before Cancel POST", async () => {
    await withApplyObserver(async (h) => {
      h.state.observe = true;
      await expect(h.mutate()).rejects.toThrow("verified administrator");
      expect(h.posts()).toBe(0);
      expect(h.pending.current).toBeNull();
    }, "cancel");
  });

  it("retains a current Cancel ACK during parent refresh with the unchanged plan-only wire", async () => {
    await withApplyObserver(async (h) => {
      h.holdPost();
      const result = h.mutate();
      await h.postStarted.promise;
      h.view.current.detailReady = () => false;
      h.view.current.previewFetching = true;
      h.view.current.previewUpdatedAt = 43;
      h.setFeedback.mockClear();
      const invalidate = vi.spyOn(h.client, "invalidateQueries");
      try {
        h.releasePost();
        expect(await result).toEqual({ planId: h.ticket.planId, status: "cancelled" });
        const posts = h.transport.mock.calls.filter(([, init]) => init?.method === "POST");
        expect(posts).toHaveLength(1);
        expect(posts[0]![0]).toBe("/library/rename-cancel");
        expect(JSON.parse(posts[0]![1]!.body as string)).toEqual({ planId: h.ticket.planId });
        expect(h.setFeedback).toHaveBeenCalledWith(expect.objectContaining({ kind: "success" }));
        expect(h.setJob).not.toHaveBeenCalled();
        expect(invalidate).toHaveBeenCalledWith({
          queryKey: ["rename-operations", h.ticket.resourceRef],
        });
      } finally {
        invalidate.mockRestore();
      }
    }, "cancel");
  });

  it.each([
    null,
    { planId: "wrong-plan", status: "cancelled" },
    { planId: `rename-${"b".repeat(64)}`, status: "queued" },
  ])("retains strict Cancel ACK validation without retry for %j", async (acknowledgment) => {
    await withApplyObserver(async (h) => {
      h.setCancelAck(acknowledgment);
      await expect(h.mutate()).rejects.toThrow("Unverified cancellation");
      expect(h.posts()).toBe(1);
      expect(h.setFeedback).toHaveBeenCalledWith(expect.objectContaining({ kind: "error" }));
      expect(h.setJob).not.toHaveBeenCalled();
      expect(h.pending.current).toBeNull();
    }, "cancel");
  });
});

describe("Music committed ACK during parent refresh", () => {
  it.each(["recover", "apply"] as const)(
    "retains verified %s ACK while its same-scope parent is refetching",
    async (mutationName) => {
      await withApplyObserver(async (h) => {
        h.holdPost();
        const result = h.mutate();
        h.holdReview.resolve(h.ticket.reviewed);
        await h.postStarted.promise;
        h.setFeedback.mockClear();
        h.setJob.mockClear();
        h.view.current.detailReady = () => false;
        h.view.current.previewFetching = true;
        h.view.current.previewUpdatedAt = 43;
        h.releasePost();
        expect(await result).toMatchObject({ planId: `rename-${h.ticket.token}` });
        expect(h.posts()).toBe(1);
        expect(h.pending.current).toBeNull();
        expect(h.setJob).toHaveBeenCalledWith({
          resourceRef: h.ticket.resourceRef,
          jobId: "00000000-0000-4000-8000-000000000001",
          label: mutationName === "recover" ? "Metadata recovery job" : "Rename job",
        });
        expect(h.setFeedback).toHaveBeenCalledWith(
          expect.objectContaining({
            resourceRef: h.ticket.resourceRef,
            kind: "success",
          })
        );
      }, mutationName);
    }
  );
});
