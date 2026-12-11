import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import type * as ReactModule from "react";
import type * as QueryModule from "@tanstack/react-query";

const h = vi.hoisted(() => ({
  states: [] as unknown[],
  refs: [] as Array<{ current: unknown }>,
  effects: [] as Array<unknown[]>,
  cleanups: [] as Array<() => void>,
  cursor: 0,
  refCursor: 0,
  effectCursor: 0,
  mutationCursor: 0,
  options: [] as Array<{
    networkMode: string;
    retry: boolean;
    mutationFn: (value: unknown) => Promise<unknown>;
    onSuccess: (value: unknown) => void;
    onError: (error: Error, value: unknown) => void;
  }>,
  variables: [] as unknown[],
  actor: "actor",
  role: "admin",
  ready: true,
  sessionError: false,
  session: vi.fn(),
  api: vi.fn(),
  invalidates: vi.fn(),
  busy: vi.fn(),
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof ReactModule>()),
  useState(initial: unknown) {
    const index = h.cursor++;
    if (!(index in h.states)) h.states[index] = initial;
    return [
      h.states[index],
      (value: unknown) => {
        h.states[index] = typeof value === "function" ? value(h.states[index]) : value;
      },
    ];
  },
  useRef(initial: unknown) {
    return (h.refs[h.refCursor++] ??= { current: initial });
  },
  useSyncExternalStore(_subscribe: unknown, read: () => boolean) {
    return read();
  },
  useEffect(callback: () => (() => void) | undefined, dependencies: unknown[]) {
    const index = h.effectCursor++;
    const prior = h.effects[index];
    if (
      !prior ||
      prior.length !== dependencies.length ||
      dependencies.some((value, i) => !Object.is(value, prior[i]))
    ) {
      h.effects[index] = [...dependencies];
      const cleanup = callback();
      if (cleanup) h.cleanups.push(cleanup);
    }
  },
}));
vi.mock("../auth.js", () => ({
  useSession: () => ({
    isSuccess: !h.sessionError,
    isError: h.sessionError,
    data: { user: { id: h.actor, role: h.role } },
    refetch: h.session,
  }),
}));
vi.mock("../lib/api.js", () => ({ api: h.api }));
vi.mock("@tanstack/react-query", async (original) => ({
  onlineManager: (await original<typeof QueryModule>()).onlineManager,
  useQueryClient: () => ({ invalidateQueries: h.invalidates }),
  useMutation(options: (typeof h.options)[number]) {
    const index = h.mutationCursor++;
    h.options[index] = options;
    return {
      isPending: false,
      mutate: (value: unknown) => {
        h.variables[index] = value;
      },
    };
  },
}));
import { onlineManager } from "@tanstack/react-query";
import { EditMusicArtistName } from "./EditMusicArtistName.js";
type Element = ReactElement<Record<string, unknown>>;
function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as Element;
  return [element, ...elements(element.props.children)];
}
const artistId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const snapshot = {
  artistId,
  name: "Original Artist",
  revision: "a".repeat(64),
  albumCount: 1,
  field: null,
  access: { canEdit: true, reason: null },
};
const ack = {
  ...snapshot,
  name: "Reviewed Artist",
  revision: "b".repeat(64),
  field: {
    value: "Reviewed Artist",
    sourceProvider: "manual",
    sourceId: null,
    fetchedAt: "2026-10-12T00:00:00Z",
    confidence: 1,
    locked: true,
    stale: false,
  },
};
function render(id = artistId, name = "Original Artist") {
  h.cursor = h.refCursor = h.effectCursor = h.mutationCursor = 0;
  return elements(
    EditMusicArtistName({
      artistId: id,
      artistName: name,
      detailReady: () => h.ready,
      onBusyChange: h.busy,
    })
  );
}
async function review() {
  const button = render().find((element) => element.props.title === "Edit Artist name")!;
  (button.props.onClick as () => void)();
  render();
  const value = await h.options[0]!.mutationFn(h.variables[0]);
  h.options[0]!.onSuccess(value);
  render();
  return { review: value, name: "Reviewed Artist", action: "save" };
}
const puts = () => h.api.mock.calls.filter((call) => call[1]?.method === "PUT");
beforeEach(() => {
  h.states = [];
  h.refs = [];
  h.effects = [];
  h.options = [];
  h.variables = [];
  h.actor = "actor";
  h.role = "admin";
  h.ready = true;
  h.sessionError = false;
  h.busy.mockReset();
  h.invalidates.mockReset();
  h.session
    .mockReset()
    .mockResolvedValue({ isSuccess: true, data: { user: { id: "actor", role: "admin" } } });
  h.api
    .mockReset()
    .mockImplementation(async (url: string, options?: { method?: string }) =>
      options?.method === "PUT"
        ? ack
        : url === "/operations/mode"
          ? { semantics: { mode: "normal" } }
          : url === "/operations/observe"
            ? { observe: false }
            : snapshot
    );
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
    callback();
    return 1;
  });
  onlineManager.setOnline(true);
});
afterEach(() => {
  for (const cleanup of h.cleanups) cleanup();
  h.cleanups = [];
  onlineManager.setOnline(true);
  vi.unstubAllGlobals();
});
it("uses non-pausing non-retrying review and save operations", () => {
  render();
  for (const options of h.options) {
    expect(options.networkMode).toBe("always");
    expect(options.retry).toBe(false);
  }
});
it.each(["offline", "ABA"])(
  "revokes %s review without a write or reconnect replay",
  async (kind) => {
    const value = await review();
    onlineManager.setOnline(false);
    if (kind === "ABA") onlineManager.setOnline(true);
    expect(render().some((element) => element.props.type === "submit")).toBe(false);
    await expect(h.options[1]!.mutationFn(value)).rejects.toThrow();
    expect(puts()).toHaveLength(0);
  }
);
it.each(["connection", "actor", "scope", "scope-ABA", "unmount", "parent"])(
  "blocks %s drift during session preflight",
  async (kind) => {
    const value = await review();
    h.session.mockImplementation(async () => {
      if (kind === "connection") {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
      }
      if (kind === "actor") {
        h.actor = "other";
        render();
      }
      if (kind === "scope" || kind === "scope-ABA") {
        render("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
        if (kind === "scope-ABA") render();
      }
      if (kind === "unmount") for (const cleanup of h.cleanups) cleanup();
      if (kind === "parent") h.ready = false;
      return { isSuccess: true, data: { user: { id: "actor", role: "admin" } } };
    });
    await expect(h.options[1]!.mutationFn(value)).rejects.toThrow();
    expect(puts()).toHaveLength(0);
  }
);
it.each([true, undefined, null, 0])(
  "refuses observe=%s rather than treating unknown as permission",
  async (observe) => {
    const value = await review();
    h.api.mockImplementation(async (url: string) =>
      url === "/operations/observe"
        ? { observe }
        : url === "/operations/mode"
          ? { semantics: { mode: "normal" } }
          : snapshot
    );
    await expect(h.options[1]!.mutationFn(value)).rejects.toThrow(/Normal mode/);
    expect(puts()).toHaveLength(0);
  }
);
it("refuses stale current review before sending PUT", async () => {
  const value = await review();
  h.api.mockImplementation(async (url: string) =>
    url === "/operations/observe"
      ? { observe: false }
      : url === "/operations/mode"
        ? { semantics: { mode: "normal" } }
        : { ...snapshot, revision: "c".repeat(64) }
  );
  await expect(h.options[1]!.mutationFn(value)).rejects.toThrow(/review changed/);
  expect(puts()).toHaveLength(0);
});
it("validates exact acknowledgement and keeps the new name rather than overwriting it with old review fields", async () => {
  const value = await review();
  const result = await h.options[1]!.mutationFn(value);
  expect(result).toMatchObject({ name: "Reviewed Artist", revision: "b".repeat(64) });
  expect(puts()).toHaveLength(1);
  expect(h.busy.mock.calls.map((call) => call[0])).toEqual([true, false]);
});
it("keeps a valid late offline acknowledgement as history without replay or refresh writes", async () => {
  const value = await review();
  h.api.mockImplementation(async (url: string, options?: { method?: string }) => {
    if (options?.method === "PUT") {
      onlineManager.setOnline(false);
      return ack;
    }
    return url === "/operations/observe"
      ? { observe: false }
      : url === "/operations/mode"
        ? { semantics: { mode: "normal" } }
        : snapshot;
  });
  const result = await h.options[1]!.mutationFn(value);
  h.options[1]!.onSuccess(result);
  expect(puts()).toHaveLength(1);
  expect(h.invalidates.mock.calls.every((call) => call[0].refetchType === "none")).toBe(true);
  onlineManager.setOnline(true);
  expect(puts()).toHaveLength(1);
});
it.each(["identity", "name", "manual", "lock"])(
  "refuses invalid %s acknowledgement",
  async (kind) => {
    const value = await review();
    h.api.mockImplementation(async (url: string, options?: { method?: string }) =>
      options?.method === "PUT"
        ? {
            ...ack,
            ...(kind === "identity" ? { artistId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" } : {}),
            ...(kind === "name" ? { name: "Unrelated name" } : {}),
            field: {
              ...ack.field,
              ...(kind === "manual" ? { sourceProvider: "provider" } : {}),
              ...(kind === "lock" ? { locked: false } : {}),
            },
          }
        : url === "/operations/observe"
          ? { observe: false }
          : url === "/operations/mode"
            ? { semantics: { mode: "normal" } }
            : snapshot
    );
    await expect(h.options[1]!.mutationFn(value)).rejects.toThrow(/Unverified/);
    expect(h.invalidates).not.toHaveBeenCalled();
  }
);
it("preserves a dirty draft while revoking review after a same-Artist canonical refresh", async () => {
  await review();
  const input = render().find((element) => element.props.maxLength === 1000)!;
  (input.props.onChange as (event: unknown) => void)({ target: { value: "Unsaved correction" } });
  render(artistId, "Provider changed the current name");
  expect(h.states[2]).toBe("Unsaved correction");
  expect(h.states[1]).toBe(null);
});
it("blocks session-error drift after a successful fresh session but before the mode read finishes", async () => {
  const value = await review();
  h.api.mockImplementation(async (url: string, options?: { method?: string }) => {
    if (url === "/operations/mode") {
      h.sessionError = true;
      render();
      return { semantics: { mode: "normal" } };
    }
    return options?.method === "PUT"
      ? ack
      : url === "/operations/observe"
        ? { observe: false }
        : snapshot;
  });
  await expect(h.options[1]!.mutationFn(value)).rejects.toThrow();
  expect(puts()).toHaveLength(0);
});
