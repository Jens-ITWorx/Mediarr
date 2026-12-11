import { readFileSync } from "node:fs";
import { runInNewContext } from "../i18n/test-context.js";
import ts from "typescript";
import { expect, it } from "vitest";
import { MutationObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import type { MusicRenditionAcquisitionReview } from "@mediarr/contracts";
import {
  musicRenditionAcquisitionAcquirePath,
  musicRenditionAcquisitionConfirmBody,
  musicRenditionAcquisitionReviewPath,
  musicRenditionAcquisitionReviewMatches,
  parseMusicRenditionAcquisitionAck,
  musicRenditionAcquisitionTicketIsCurrent,
  parseMusicRenditionAcquisitionReview,
} from "../lib/music-rendition-acquisition.js";

const source = ts.createSourceFile(
  "MusicRenditionAcquisition.tsx",
  readFileSync(new URL("./MusicRenditionAcquisition.tsx", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
let queryFn: ts.ArrowFunction | undefined;
let mutationFn: ts.ArrowFunction | undefined;
let begin: ts.ArrowFunction | undefined;
let back: ts.ArrowFunction | undefined;
let freezeSnapshot: ts.FunctionDeclaration | undefined;
const networkModes: string[] = [];
function visit(node: ts.Node) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "freezeSnapshot") freezeSnapshot = node;
  if (ts.isVariableDeclaration(node) && node.initializer && ts.isArrowFunction(node.initializer)) {
    if (node.name.getText(source) === "beginAcquisition") begin = node.initializer;
    if (node.name.getText(source) === "backToRepresentations") back = node.initializer;
  }
  if (ts.isPropertyAssignment(node) && ts.isArrowFunction(node.initializer)) {
    if (node.name.getText(source) === "queryFn") queryFn = node.initializer;
    if (node.name.getText(source) === "mutationFn") mutationFn = node.initializer;
  }
  if (ts.isPropertyAssignment(node) && node.name.getText(source) === "networkMode")
    networkModes.push(node.initializer.getText(source));
  ts.forEachChild(node, visit);
}
visit(source);

const albumId = "11111111-1111-4111-8111-111111111111";
const editionId = "22222222-2222-4222-8222-222222222222";
const representationId = "33333333-3333-4333-8333-333333333333";
const actorUserId = "44444444-4444-4444-8444-444444444444";
const readinessRevision = "c".repeat(64);
const reviewValue = (): MusicRenditionAcquisitionReview => ({
  version: 1,
  actorUserId,
  target: { albumIdentityId: albumId, editionId, representationId },
  bindingRevision: "a".repeat(64),
  reviewToken: "b".repeat(64),
  slotKey: "flac",
  root: { id: "55555555-5555-4555-8555-555555555555", label: "Archive root" },
  audioGoal: { version: 1, tier: "lossless", codec: "flac" },
  quality: {
    requireComplete: { value: true, source: "entity" },
    minFormatTier: { value: "lossless", source: "library" },
    renditionTarget: {
      value: { version: 1, tier: "lossless", codec: "flac" },
      source: "representation",
    },
  },
  tracks: { total: 10, registered: 7, unmapped: 3, registeredMissing: 1 },
  access: { canAcquire: true, reason: null },
});
const acknowledgement = () => ({
  version: 1,
  target: { albumIdentityId: albumId, editionId, representationId },
  jobId: "66666666-6666-4666-8666-666666666666",
  disposition: "queued",
});

function execute<T>(callback: ts.ArrowFunction, context: Record<string, unknown>): T {
  const output = ts.transpileModule(`(${callback.getText(source)})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  return runInNewContext(output, context, { timeout: 1000 }) as T;
}

function executeBegin(context: Record<string, unknown>): () => void {
  const output = ts.transpileModule(
    `${freezeSnapshot!.getText(source)}; (${begin!.getText(source)})`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }
  ).outputText;
  return runInNewContext(output, context, { timeout: 1000 }) as () => void;
}

async function fixture(initial: Partial<ReturnType<typeof reviewValue>> = {}) {
  const queryClient = new QueryClient();
  const states = {
    notice: [] as (string | null)[],
    uncertain: [] as boolean[],
    inFlight: [] as boolean[],
    postState: [] as boolean[],
    postPending: [] as boolean[],
    refreshes: 0,
    backs: 0,
  };
  const live = {
    current: {
      scope: "fixture-scope",
      generation: 3,
      connectivity: 4,
      alive: true,
      actorUserId,
      actorRole: "admin",
      sessionError: false,
      parentCurrent: true,
      parentRevision: readinessRevision,
    },
  };
  const reviewed = parseMusicRenditionAcquisitionReview(
    { ...reviewValue(), ...initial },
    { albumId, editionId, representationId, actorUserId }
  );
  let serverReview: MusicRenditionAcquisitionReview = reviewed;
  let serverAck: unknown = acknowledgement();
  let online = true;
  let observe = false;
  let mode = "normal";
  let postCount = 0;
  let reviewReads = 0;
  let actorReads = 0;
  const requests: { path: string; options?: { method?: string; body?: string } }[] = [];
  let afterReview: (() => void) | null = null;
  let afterPost: (() => void) | null = null;
  let sessionRefetch: () => Promise<unknown> = async () => ({
    isSuccess: true,
    isError: false,
    data: { user: { id: actorUserId, role: "admin" } },
  });
  const api = async (path: string, options?: { method?: string; body?: string }) => {
    requests.push({ path, ...(options ? { options } : {}) });
    if (path === musicRenditionAcquisitionReviewPath(albumId, representationId, editionId)) {
      reviewReads++;
      return serverReview;
    }
    if (path === "/operations/mode") return { semantics: { mode } };
    if (path === "/operations/observe") return { observe };
    if (path.endsWith("/acquire") && options?.method === "POST") {
      postCount++;
      afterPost?.();
      return serverAck;
    }
    throw new Error(`Unexpected synthetic request ${options?.method ?? "GET"} ${path}`);
  };
  const context: Record<string, unknown> = {
    albumId,
    editionId,
    representationId,
    actorUserId,
    api,
    live,
    onlineManager: { isOnline: () => online },
    musicRenditionAcquisitionReviewPath,
    musicRenditionAcquisitionAcquirePath,
    musicRenditionAcquisitionConfirmBody,
    musicRenditionAcquisitionReviewMatches,
    parseMusicRenditionAcquisitionAck,
    musicRenditionAcquisitionTicketIsCurrent,
    parseMusicRenditionAcquisitionReview,
    session: {
      data: { user: { id: actorUserId, role: "admin" } },
      isSuccess: true,
      isError: false,
      refetch: () => {
        actorReads++;
        return sessionRefetch();
      },
    },
    review: undefined,
    currentReview: reviewed,
    readinessRevision,
    parentCurrent: true,
    confirmationKey: "confirmed",
    confirmedKey: { current: "confirmed" },
    confirmedRef: { current: "confirmed" },
    uncertain: false,
    pending: { current: false },
    submitted: { current: null as unknown },
    postOwner: { current: null as unknown },
    setNotice: (value: string | null) => states.notice.push(value),
    setUncertain: (value: boolean) => states.uncertain.push(value),
    setInFlight: (value: boolean) => states.inFlight.push(value),
    onPostPending: (value: boolean) => states.postPending.push(value),
    setPostPending: (value: boolean) => states.postState.push(value),
    setConfirmedKey: () => {},
    onQueued: async () => {
      states.refreshes++;
    },
    onBack: () => {
      states.backs++;
    },
    structuredClone,
    Object,
  };
  const productionQueryFn = execute<(args: { signal: AbortSignal }) => Promise<unknown>>(
    queryFn!,
    context
  );
  const reviewQuery = new QueryObserver(queryClient, {
    queryKey: ["music-rendition-acquisition-review", albumId, editionId, representationId],
    queryFn: productionQueryFn,
    networkMode: "always",
    retry: false,
    staleTime: 0,
  });
  await reviewQuery.refetch();
  context.review = {
    refetch: async () => {
      const result = await reviewQuery.refetch();
      afterReview?.();
      return result;
    },
  };
  const productionMutationFn = execute<(ticket: unknown) => Promise<unknown>>(mutationFn!, context);
  const mutation = new MutationObserver(queryClient, {
    mutationFn: productionMutationFn,
    networkMode: "always",
    retry: false,
  });
  let operation: Promise<unknown> | null = null;
  context.acquisition = {
    mutate: (ticket: unknown) => {
      operation = mutation.mutate(ticket);
    },
  };
  const start = () => executeBegin(context)();
  const cancel = () => execute<() => void>(back!, context)();
  return {
    context,
    live,
    states,
    requests,
    reviewQuery,
    queryClient,
    mutation,
    start,
    cancel,
    async settled() {
      await operation;
    },
    setOnline(value: boolean) {
      online = value;
      live.current.connectivity++;
    },
    setObserve(value: boolean) {
      observe = value;
    },
    setMode(value: string) {
      mode = value;
    },
    setSessionRefetch(value: () => Promise<unknown>) {
      sessionRefetch = value;
    },
    setAfterReview(value: (() => void) | null) {
      afterReview = value;
    },
    setAfterPost(value: (() => void) | null) {
      afterPost = value;
    },
    setServerReview(value: MusicRenditionAcquisitionReview) {
      serverReview = value;
    },
    setServerAck(value: unknown) {
      serverAck = value;
    },
    get posts() {
      return postCount;
    },
    get reviewReads() {
      return reviewReads;
    },
    get actorReads() {
      return actorReads;
    },
  };
}

it("uses one-shot, non-pausing query and mutation boundaries", () => {
  expect(queryFn).toBeDefined();
  expect(mutationFn).toBeDefined();
  expect(networkModes).toEqual(['"always"', '"always"']);
});

it("reads a strict current review without sending a command", async () => {
  const f = await fixture();
  expect(f.reviewReads).toBe(1);
  expect(f.posts).toBe(0);
  expect(f.requests.every((request) => request.options?.method !== "POST")).toBe(true);
  expect(f.reviewQuery.getCurrentResult().data).toMatchObject({
    actorUserId,
    target: { albumIdentityId: albumId, editionId, representationId },
  });
  f.queryClient.clear();
});

it("posts the exact confirmed review once and refreshes only after its strict acknowledgement", async () => {
  const f = await fixture();
  f.start();
  await f.settled();
  expect(f.posts).toBe(1);
  const post = f.requests.find((request) => request.options?.method === "POST");
  expect(post?.path).toBe(`/music/albums/${albumId}/representations/${representationId}/acquire`);
  expect(JSON.parse(post!.options!.body!)).toEqual({
    version: 1,
    editionId,
    expectedBindingRevision: "a".repeat(64),
    reviewToken: "b".repeat(64),
  });
  expect(f.states.postPending).toEqual([true, false]);
  expect(f.states.refreshes).toBe(1);
  expect(f.states.notice).toEqual([null, "Acquisition queued for this slot."]);
  expect(f.posts).toBe(1);
  f.queryClient.clear();
});

it.each([
  ["Observe mode", async (f: Awaited<ReturnType<typeof fixture>>) => f.setObserve(true)],
  ["non-normal mode", async (f: Awaited<ReturnType<typeof fixture>>) => f.setMode("safe")],
  [
    "offline ABA",
    async (f: Awaited<ReturnType<typeof fixture>>) => f.setAfterReview(() => f.setOnline(false)),
  ],
  [
    "scope drift",
    async (f: Awaited<ReturnType<typeof fixture>>) =>
      f.setAfterReview(() => {
        f.live.current.generation++;
      }),
  ],
  [
    "parent drift",
    async (f: Awaited<ReturnType<typeof fixture>>) =>
      f.setAfterReview(() => {
        f.live.current.parentCurrent = false;
      }),
  ],
  [
    "actor drift",
    async (f: Awaited<ReturnType<typeof fixture>>) =>
      f.setAfterReview(() => {
        f.live.current.actorRole = "viewer";
      }),
  ],
])("does not POST after %s", async (_name, drift) => {
  const f = await fixture();
  await drift(f);
  f.start();
  await f.settled();
  expect(f.posts).toBe(0);
  expect(f.states.refreshes).toBe(0);
  expect(f.states.postPending).toEqual([]);
  f.queryClient.clear();
});

it("uses separate review access and claims a confirmation synchronously", async () => {
  const denied = await fixture({
    access: { canAcquire: false, reason: "Policy denies acquisition" },
  });
  denied.start();
  expect(denied.actorReads).toBe(0);
  expect(denied.posts).toBe(0);
  denied.queryClient.clear();

  const f = await fixture();
  let release!: (value: unknown) => void;
  f.setSessionRefetch(
    () =>
      new Promise((resolve) => {
        release = resolve;
      })
  );
  f.start();
  f.start();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(f.actorReads).toBe(1);
  release({ isSuccess: true, isError: false, data: { user: { id: actorUserId, role: "admin" } } });
  await f.settled();
  expect(f.posts).toBe(1);
  f.queryClient.clear();
});

it("cancels pre-POST work when the review is closed", async () => {
  const f = await fixture();
  let release!: (value: unknown) => void;
  f.setSessionRefetch(
    () =>
      new Promise((resolve) => {
        release = resolve;
      })
  );
  f.start();
  await Promise.resolve();
  f.cancel();
  release({ isSuccess: true, isError: false, data: { user: { id: actorUserId, role: "admin" } } });
  await f.settled();
  expect(f.posts).toBe(0);
  expect(f.states.backs).toBe(1);
  expect(f.states.postPending).toEqual([]);
  f.queryClient.clear();
});

it("does not publish a late acknowledgement after connectivity changes", async () => {
  const f = await fixture();
  f.setAfterPost(() => f.setOnline(false));
  f.start();
  await f.settled();
  expect(f.posts).toBe(1);
  expect(f.states.refreshes).toBe(0);
  expect(f.states.notice).toEqual([null]);
  expect(f.states.postPending).toEqual([true, false]);
  f.queryClient.clear();
});

it("does not settle an invalid acknowledgement or permit automatic replay", async () => {
  const f = await fixture();
  f.setServerAck({
    ...acknowledgement(),
    target: { ...acknowledgement().target, editionId: representationId },
  });
  f.start();
  await f.settled();
  f.start();
  expect(f.posts).toBe(1);
  expect(f.states.refreshes).toBe(0);
  expect(f.states.uncertain).toEqual([true]);
  expect(f.states.postPending).toEqual([true, false]);
  f.queryClient.clear();
});
