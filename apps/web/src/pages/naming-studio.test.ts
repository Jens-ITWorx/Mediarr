import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import type * as ReactModule from "react";
import type * as QueryModule from "@tanstack/react-query";

const harness = vi.hoisted(() => ({
  states: [] as unknown[],
  cursor: 0,
  refs: [] as Array<{ current: unknown }>,
  refCursor: 0,
  effectStarted: false,
  cleanups: [] as Array<() => void>,
  sessionRefetch: vi.fn(),
  modeRefetch: vi.fn(),
  mutationCursor: 0,
  mutations: [] as Array<Record<string, unknown>>,
  options: [] as Array<{
    mutationFn: (body: unknown) => Promise<unknown>;
    onSuccess?: (body: unknown) => Promise<void>;
  }>,
  templates: {
    defaults: { movieFile: "{title}", seasonFolder: "Season {season:00}", artistFolder: "{Artist}",
      albumFolder: "{Album} - {Edition}", trackFile: "{Disc:0}-{Track:00} {Title}" },
    overrides: { movieFile: "Saved movie" },
  },
  pending: false,
  failed: false,
  observe: false as unknown,
  modeLoaded: true,
  role: "admin",
  api: vi.fn(),
}));

vi.mock("react", async (original) => ({
  ...(await original<typeof ReactModule>()),
  useState(initial: unknown) {
    const index = harness.cursor++;
    if (!(index in harness.states)) harness.states[index] = initial;
    return [
      harness.states[index],
      (next: unknown) => {
        harness.states[index] = typeof next === "function" ? next(harness.states[index]) : next;
      },
    ];
  },
  useRef(initial: unknown) {
    return harness.refs[harness.refCursor++] ??= { current: initial };
  },
  useSyncExternalStore(_subscribe: unknown, read: () => boolean) { return read(); },
  useId() { return "naming-tokens"; },
  useEffect(callback: () => () => void) {
    if (!harness.effectStarted) {
      harness.effectStarted = true;
      harness.cleanups.push(callback());
    }
  },
}));
vi.mock("../auth.js", () => ({ useSession: () => ({ data: { user: { id: "actor", role: harness.role } },
  refetch: harness.sessionRefetch }) }));
vi.mock("../lib/api.js", () => ({ api: harness.api }));
vi.mock("@tanstack/react-query", async (original) => ({
  onlineManager: (await original<typeof QueryModule>()).onlineManager,
  useQuery: ({ queryKey }: { queryKey: string[] }) =>
    queryKey[0] === "operations-observe"
      ? { isSuccess: harness.modeLoaded, data: { observe: harness.observe }, refetch: harness.modeRefetch }
      : {
          isSuccess: !harness.pending && !harness.failed,
          isPending: harness.pending,
          isError: harness.failed,
          data: harness.pending ? undefined : harness.templates,
          error: new Error("offline"),
          refetch: vi.fn(),
        },
  useQueryClient: () => ({
    setQueryData: (_key: unknown, update: (data: unknown) => typeof harness.templates) => {
      harness.templates = update(harness.templates);
    },
    invalidateQueries: vi.fn(),
  }),
  useMutation: (options: (typeof harness.options)[number]) => {
    const index = harness.mutationCursor++;
    harness.options[index] = options;
    return (harness.mutations[index] ??= { mutate: vi.fn(), isPending: false });
  },
}));

import { NamingStudio } from "../components/NamingStudio.js";
import { onlineManager } from "@tanstack/react-query";

type Element = ReactElement<Record<string, unknown>>;
function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as Element;
  return [element, ...elements(element.props.children)];
}
function render() {
  harness.cursor = 0;
  harness.refCursor = 0;
  harness.mutationCursor = 0;
  return elements(NamingStudio());
}
function input(tree: Element[]) {
  return tree.find((e) => e.type === "input")!;
}
function button(tree: Element[], label: string) {
  return tree.find((e) => e.props.children === label)!;
}
function change(element: Element, value: string) {
  (element.props.onChange as (event: unknown) => void)({ target: { value } });
}
function click(element: Element) {
  (element.props.onClick as () => void)();
}

beforeEach(() => {
  harness.refs = [];
  harness.effectStarted = false;
  harness.states = [];
  harness.mutations = [];
  harness.options = [];
  harness.templates = {
    defaults: { movieFile: "{title}", seasonFolder: "Season {season:00}", artistFolder: "{Artist}",
      albumFolder: "{Album} - {Edition}", trackFile: "{Disc:0}-{Track:00} {Title}" },
    overrides: { movieFile: "Saved movie" },
  };
  harness.pending = false;
  harness.failed = false;
  harness.observe = false;
  harness.modeLoaded = true;
  harness.role = "admin";
  harness.api.mockReset().mockResolvedValue({ ok: true });
  harness.sessionRefetch.mockReset().mockResolvedValue({ isSuccess: true, data: { user: { id: "actor", role: "admin" } } });
  harness.modeRefetch.mockReset().mockResolvedValue({ isSuccess: true, data: { observe: false } });
});
afterEach(() => {
  for (const cleanup of harness.cleanups) cleanup();
  harness.cleanups = [];
  onlineManager.setOnline(true);
});

describe("Naming Studio operator flow", () => {
  it("revokes a Music path preview after a saved sibling template changes", async () => {
    harness.states = ["albumFolder", {}];
    render();
    harness.api.mockResolvedValueOnce({ valid: true, unknownTokens: [],
      sample: { fileName: "Album", path: "OLD_ARTIST/Album" } });
    const preview = await harness.options[0]!.mutationFn({ key: "albumFolder",
      template: "{Album} - {Edition}", domain: "music" });
    harness.mutations[0]!.data = preview;
    expect(JSON.stringify(render())).toContain("OLD_ARTIST/Album");
    change(render().find((e) => e.type === "select")!, "artistFolder");
    render();
    await harness.options[1]!.onSuccess!({ key: "artistFolder", template: "Managed {Artist}" });
    change(render().find((e) => e.type === "select")!, "albumFolder");
    expect(JSON.stringify(render())).not.toContain("OLD_ARTIST/Album");
  });
  it.each([undefined, null, 0])("refuses an unverified Observe state (%s)", async (observe) => {
    harness.states = ["albumFolder", { albumFolder: "Changed {Album}" }];
    harness.observe = observe;
    expect(button(render(), "Save template").props.disabled).toBe(true);
    harness.observe = false;
    render();
    harness.modeRefetch.mockResolvedValueOnce({ isSuccess: true, data: { observe } });
    await expect(harness.options[1]!.mutationFn({ key: "albumFolder", template: "{Album}" })).rejects.toThrow();
    expect(harness.api).not.toHaveBeenCalled();
  });
  it.each(["artistFolder", "albumFolder", "trackFile"])("exposes Music preview and save for the exact key (%s)", async (key) => {
    let tree = render();
    expect(tree.filter((e) => e.type === "option").some((e) => e.props.value === key)).toBe(true);
    change(tree.find((e) => e.type === "select")!, key);
    tree = render();
    const value = String(input(tree).props.value);
    await harness.options[0]!.mutationFn({ key, template: value, domain: "music" });
    expect(harness.api).toHaveBeenLastCalledWith("/naming/preview", { method: "POST",
      body: JSON.stringify({ domain: "music", template: value, key }) });
    await harness.options[1]!.mutationFn({ key, template: value });
    expect(harness.api).toHaveBeenLastCalledWith(`/naming/templates/${key}`, {
      method: "PUT", body: JSON.stringify({ template: value }) });
  });
  it.each(["session", "mode"])("rejects a brief disconnect/reconnect during save %s preflight", async (stage) => {
    render();
    const result = stage === "session" ? { isSuccess: true, data: { user: { id: "actor", role: "admin" } } } :
      { isSuccess: true, data: { observe: false } };
    (stage === "session" ? harness.sessionRefetch : harness.modeRefetch).mockImplementationOnce(async () => {
      onlineManager.setOnline(false); onlineManager.setOnline(true); return result;
    });
    await expect(harness.options[1]!.mutationFn({ key: "albumFolder", template: "{Album}" })).rejects.toThrow();
    expect(harness.api).not.toHaveBeenCalled();
  });
  it("does not submit or queue an offline save", async () => {
    harness.states = ["albumFolder", { albumFolder: "Changed {Album}" }];
    onlineManager.setOnline(false);
    expect(button(render(), "Save template").props.disabled).toBe(true);
    await expect(harness.options[1]!.mutationFn({ key: "albumFolder", template: "{Album}" })).rejects.toThrow();
    onlineManager.setOnline(true);
    expect(harness.api).not.toHaveBeenCalled();
  });
  it("loads saved values after asynchronous loading and preserves distinct unsaved drafts when switching template type", () => {
    harness.pending = true;
    expect(input(render()).props.disabled).toBe(true);
    harness.pending = false;
    let tree = render();
    expect(input(tree).props.value).toBe("Saved movie");
    change(input(tree), "Movie draft");
    change(
      tree.find((e) => e.type === "select")!,
      "seasonFolder"
    );
    tree = render();
    expect(input(tree).props.value).toBe("Season {season:00}");
    change(input(tree), "Series season draft");
    change(
      tree.find((e) => e.type === "select")!,
      "movieFile"
    );
    expect(input(render()).props.value).toBe("Movie draft");
  });

  it("blocks save in Observe, for non-admins, unknown mode and failed settings reads, while allowing Observe preview", () => {
    harness.states = ["movieFile", { movieFile: "changed" }];
    harness.observe = true;
    const tree = render();
    expect(button(tree, "Save template").props.disabled).toBe(true);
    expect(tree.find((e) => e.props.type === "submit")!.props.disabled).toBe(false);
    harness.observe = false;
    harness.role = "user";
    expect(button(render(), "Save template").props.disabled).toBe(true);
    harness.role = "admin";
    harness.modeLoaded = false;
    expect(button(render(), "Save template").props.disabled).toBe(true);
    harness.modeLoaded = true;
    harness.failed = true;
    expect(button(render(), "Save template").props.disabled).toBe(true);
  });

  it("restores the bundled default as a reviewable draft and persists the exact selected key without touching media", async () => {
    let tree = render();
    click(button(tree, "Use default"));
    tree = render();
    expect(input(tree).props.value).toBe("{title}");
    expect(harness.api).not.toHaveBeenCalled();
    click(button(tree, "Save template"));
    expect(harness.mutations[1]!.mutate).toHaveBeenCalledWith({
      key: "movieFile",
      template: "{title}",
    });
    const result = await harness.options[1]!.mutationFn({ key: "movieFile", template: "{title}" });
    expect(harness.api).toHaveBeenCalledWith("/naming/templates/movieFile", {
      method: "PUT",
      body: JSON.stringify({ template: "{title}" }),
    });
    await harness.options[1]!.onSuccess!(result);
    expect(button(render(), "Save template").props.disabled).toBe(true);
  });

  it("retains a newer draft if an earlier save finishes later", async () => {
    harness.states = ["movieFile", { movieFile: "first edit" }];
    render();
    change(input(render()), "newer edit");
    await harness.options[1]!.onSuccess!({ key: "movieFile", template: "first edit" });
    expect(input(render()).props.value).toBe("newer edit");
    expect(button(render(), "Save template").props.disabled).toBe(false);
  });

  it("does not display a stale preview for a different template or updated text", () => {
    render();
    harness.mutations[0] = {
      ...harness.mutations[0],
      data: {
        key: "movieFile",
        template: "older text",
        valid: true,
        sample: { fileName: "STALE_RESULT" },
      },
    };
    expect(JSON.stringify(render())).not.toContain("STALE_RESULT");
    harness.mutations[0] = {
      ...harness.mutations[0],
      data: {
        key: "seasonFolder",
        template: "Saved movie",
        valid: true,
        sample: { fileName: "WRONG_DOMAIN" },
      },
    };
    expect(JSON.stringify(render())).not.toContain("WRONG_DOMAIN");
  });

  it("clears a rejected save message when the operator discards or corrects that template", () => {
    harness.states = ["movieFile", { movieFile: "{InvalidToken}" }];
    render();
    harness.mutations[1] = {
      ...harness.mutations[1],
      isError: true,
      variables: { key: "movieFile", template: "{InvalidToken}" },
      error: new Error("unknown naming token"),
    };
    let tree = render();
    expect(JSON.stringify(tree)).toContain("unknown naming token");
    change(input(tree), "{MovieTitle}");
    expect(JSON.stringify(render())).not.toContain("unknown naming token");
    change(input(render()), "{InvalidToken}");
    tree = render();
    click(button(tree, "Discard changes"));
    expect(JSON.stringify(render())).not.toContain("unknown naming token");
  });
});
