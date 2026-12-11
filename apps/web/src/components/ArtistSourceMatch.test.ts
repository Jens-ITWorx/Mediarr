import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import type * as ReactModule from "react";
import type * as QueryModule from "@tanstack/react-query";

const harness = vi.hoisted(() => ({
  states: [] as unknown[],
  refs: [] as Array<{ current: unknown }>,
  effects: [] as boolean[],
  cleanups: [] as Array<() => void>,
  cursor: 0,
  refCursor: 0,
  effectCursor: 0,
  mutationCursor: 0,
  mutations: [] as Array<Record<string, unknown>>,
  options: [] as Array<{
    networkMode?: string;
    retry?: boolean;
    mutationFn: (body?: unknown) => Promise<unknown>;
    onSuccess?: (body: unknown) => void;
  }>,
  actor: "actor",
  role: "admin",
  session: vi.fn(),
  api: vi.fn(),
  invalidates: vi.fn(),
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof ReactModule>()),
  useState(initial: unknown) {
    const index = harness.cursor++;
    if (!(index in harness.states)) harness.states[index] = initial;
    return [
      harness.states[index],
      (value: unknown) => {
        harness.states[index] = typeof value === "function" ? value(harness.states[index]) : value;
      },
    ];
  },
  useRef(initial: unknown) {
    return (harness.refs[harness.refCursor++] ??= { current: initial });
  },
  useSyncExternalStore(_subscribe: unknown, read: () => boolean) {
    return read();
  },
  useEffect(callback: () => (() => void) | undefined) {
    const index = harness.effectCursor++;
    if (!harness.effects[index]) {
      harness.effects[index] = true;
      const cleanup = callback();
      if (cleanup) harness.cleanups.push(cleanup);
    }
  },
}));
vi.mock("../auth.js", () => ({
  useSession: () => ({
    isSuccess: true,
    data: { user: { id: harness.actor, role: harness.role } },
    refetch: harness.session,
  }),
}));
vi.mock("../lib/api.js", () => ({ api: harness.api }));
vi.mock("@tanstack/react-query", async (original) => ({
  onlineManager: (await original<typeof QueryModule>()).onlineManager,
  useQueryClient: () => ({ invalidateQueries: harness.invalidates }),
  useMutation(options: (typeof harness.options)[number]) {
    const index = harness.mutationCursor++;
    harness.options[index] = options;
    return (harness.mutations[index] ??= { reset: vi.fn(), mutate: vi.fn() });
  },
}));
import { onlineManager } from "@tanstack/react-query";
import { ArtistSourceMatch } from "./ArtistSourceMatch.js";
type Element = ReactElement<Record<string, unknown>>;
function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as Element;
  return [element, ...elements(element.props.children)];
}
function render(artistId = "artist") {
  harness.cursor = harness.refCursor = harness.effectCursor = harness.mutationCursor = 0;
  return elements(ArtistSourceMatch({ artistId, artistName: "Existing artist" }));
}
const source = {
  mbid: "source",
  name: "Selected source",
  country: null,
  type: null,
  disambiguation: null,
  artistId: null,
  releaseGroups: [],
};
async function review() {
  render();
  harness.api.mockResolvedValueOnce({
    artistId: "artist",
    localName: "Existing artist",
    localAlbums: [],
    source,
    fingerprint: "a".repeat(64),
    alreadyLinked: false,
  });
  const result = await harness.options[1]!.mutationFn("source");
  harness.mutations[1]!.data = result;
  const checkbox = render().find((element) => element.props.type === "checkbox")!;
  (checkbox.props.onChange as (event: unknown) => void)({ target: { checked: true } });
  render();
  return result;
}
const posts = () => harness.api.mock.calls.filter((call) => call[1]?.method === "POST");
beforeEach(() => {
  harness.states = [];
  harness.refs = [];
  harness.effects = [];
  harness.mutations = [];
  harness.actor = "actor";
  harness.role = "admin";
  harness.api
    .mockReset()
    .mockResolvedValue({ linked: true, alreadyLinked: false, artistId: "artist" });
  harness.session
    .mockReset()
    .mockResolvedValue({ isSuccess: true, data: { user: { id: "actor", role: "admin" } } });
  harness.invalidates.mockReset();
  onlineManager.setOnline(true);
});
afterEach(() => {
  for (const cleanup of harness.cleanups) cleanup();
  harness.cleanups = [];
  onlineManager.setOnline(true);
});
it("uses non-pausing non-retrying operations", () => {
  render();
  for (const options of harness.options) {
    expect(options.networkMode).toBe("always");
    expect(options.retry).toBe(false);
  }
});
it.each(["offline", "ABA"])(
  "revokes a confirmed review on %s without POST or reconnect replay",
  async (kind) => {
    const value = await review();
    onlineManager.setOnline(false);
    if (kind === "ABA") onlineManager.setOnline(true);
    expect(render().some((element) => element.props.type === "checkbox")).toBe(false);
    await expect(harness.options[2]!.mutationFn(value)).rejects.toThrow();
    onlineManager.setOnline(true);
    expect(posts()).toHaveLength(0);
  }
);
it.each(["connection", "actor", "scope", "scope-ABA", "unmount"])(
  "blocks %s drift during session preflight",
  async (kind) => {
    const value = await review();
    harness.session.mockImplementationOnce(async () => {
      if (kind === "connection") {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
      }
      if (kind === "actor") {
        harness.actor = "other";
        render();
      }
      if (kind === "scope" || kind === "scope-ABA") {
        render("other");
        if (kind === "scope-ABA") render();
      }
      if (kind === "unmount") for (const cleanup of harness.cleanups) cleanup();
      return { isSuccess: true, data: { user: { id: "actor", role: "admin" } } };
    });
    await expect(harness.options[2]!.mutationFn(value)).rejects.toThrow();
    expect(posts()).toHaveLength(0);
  }
);
it.each(["user", "other", "failed"])("refuses fresh session authority %s", async (kind) => {
  const value = await review();
  harness.session.mockResolvedValueOnce({
    isSuccess: kind !== "failed",
    data: {
      user: {
        id: kind === "other" ? "other" : "actor",
        role: kind === "user" ? "user" : "admin",
      },
    },
  });
  await expect(harness.options[2]!.mutationFn(value)).rejects.toThrow();
  expect(posts()).toHaveLength(0);
});
it("retains a valid late acknowledgement offline without replay or authority", async () => {
  const value = await review();
  harness.api.mockImplementationOnce(async () => {
    onlineManager.setOnline(false);
    return { linked: true, alreadyLinked: false, artistId: "artist" };
  });
  const ack = await harness.options[2]!.mutationFn(value);
  harness.options[2]!.onSuccess!(ack);
  harness.mutations[2]!.data = ack;
  expect(JSON.stringify(render())).toContain("Artist linked.");
  expect(posts()).toHaveLength(1);
  onlineManager.setOnline(true);
  expect(posts()).toHaveLength(1);
  expect(render().some((element) => element.props.type === "checkbox")).toBe(false);
});
it.each(["actor", "scope-ABA", "unmount"])(
  "rejects a late acknowledgement after %s drift",
  async (kind) => {
    const value = await review();
    harness.api.mockImplementationOnce(async () => {
      if (kind === "actor") {
        harness.actor = "other";
        render();
      }
      if (kind === "scope-ABA") {
        render("other");
        render();
      }
      if (kind === "unmount") for (const cleanup of harness.cleanups) cleanup();
      return { linked: true, alreadyLinked: false, artistId: "artist" };
    });
    await expect(harness.options[2]!.mutationFn(value)).rejects.toThrow("context changed");
    expect(posts()).toHaveLength(1);
    expect(harness.invalidates).not.toHaveBeenCalled();
  }
);
it.each([{}, { linked: true, artistId: "other", alreadyLinked: false }])(
  "rejects malformed acknowledgement %j",
  async (ack) => {
    const value = await review();
    harness.api.mockResolvedValueOnce(ack);
    await expect(harness.options[2]!.mutationFn(value)).rejects.toThrow("Unverified");
    expect(posts()).toHaveLength(1);
  }
);
