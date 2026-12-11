import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import type * as ReactModule from "react";

const harness = vi.hoisted(() => ({
  states: [] as unknown[],
  cursor: 0,
  mutationCursor: 0,
  mutations: [] as Array<Record<string, unknown>>,
  options: [] as Array<{ mutationFn: (body: unknown) => Promise<unknown> }>,
  role: "admin",
  sessionFailure: false,
  observe: false,
  observeLoaded: true,
  observeForNextRefetch: null as boolean | null,
  campaigns: [] as Array<{
    id: string;
    name: string;
    type: string;
    domain: string | null;
    state: string;
    batchSize: number;
    cooldownHours: number;
    itemsSearched: number;
    itemsFound: number;
    lastServicedAt: string | null;
  }>,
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
  useEffect() {},
  useLayoutEffect() {},
}));
vi.mock("../auth.js", () => ({
  useSession: () => ({
    data: harness.sessionFailure ? undefined : { user: { role: harness.role } },
    isPending: false,
    isError: harness.sessionFailure,
    isSuccess: !harness.sessionFailure,
    refetch: async () => ({
      data: harness.sessionFailure ? undefined : { user: { role: harness.role } },
      isError: harness.sessionFailure,
      isSuccess: !harness.sessionFailure,
    }),
  }),
}));
vi.mock("../lib/api.js", () => ({ api: harness.api }));
vi.mock("../lib/visited-workspaces.js", () => ({ useVisitedWorkspaces: (active: string) => (id: string) => id === active }));
vi.mock("@tanstack/react-router", () => ({
  Link: "Link",
  useNavigate: () => vi.fn(),
  useSearch: () => ({}),
  useRouterState: ({ select }: { select: (state: unknown) => unknown }) =>
    select({ location: { hash: "#studio-hunt" } }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: ({ queryKey }: { queryKey: unknown[] }) =>
    queryKey[0] === "operations-observe"
      ? {
          isSuccess: harness.observeLoaded,
          isError: false,
          data: { observe: harness.observe },
          refetch: async () => {
            if (harness.observeForNextRefetch !== null)
              harness.observe = harness.observeForNextRefetch;
            return {
              isSuccess: harness.observeLoaded,
              isError: !harness.observeLoaded,
              data: { observe: harness.observe },
            };
          },
        }
      : {
          isSuccess: true,
          isPending: false,
          isError: false,
          isFetching: false,
          data: { campaigns: harness.campaigns },
          refetch: async () => ({ isError: false, data: { campaigns: harness.campaigns } }),
        },
  useQueryClient: () => ({
    invalidateQueries: vi.fn(),
    setQueryData: vi.fn(),
  }),
  useMutation: (options: { mutationFn: (body: unknown) => Promise<unknown> }) => {
    const index = harness.mutationCursor++;
    harness.options[index] = options;
    return (harness.mutations[index] ??= {
      mutate: vi.fn(),
      isPending: false,
      isError: false,
      isSuccess: false,
    });
  },
}));

import { StudioPage } from "./StudioPage.js";
import { SelectInput, TextInput } from "../components/ui/index.js";

type Element = ReactElement<Record<string, unknown>>;
function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as Element;
  return [element, ...elements(element.props.children)];
}

function findComponent(node: unknown, name: string): Element | undefined {
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findComponent(item, name);
      if (found) return found;
    }
    return undefined;
  }
  if (!node || typeof node !== "object" || !("props" in node)) return undefined;
  const element = node as Element;
  if (typeof element.type === "function" && element.type.name === name) return element;
  return findComponent(element.props.children, name);
}

function render() {
  harness.cursor = 0;
  harness.mutationCursor = 0;
  const hunt = findComponent(StudioPage(), "HuntStudio");
  if (!hunt || typeof hunt.type !== "function") throw new Error("HuntStudio was not rendered");
  return elements((hunt.type as () => unknown)());
}

function select(tree: Element[], label: string): Element {
  return tree.find(
    (element) => element.type === SelectInput && element.props["aria-label"] === label
  )!;
}

function change(element: Element, value: string) {
  (element.props.onChange as (event: unknown) => void)({ target: { value } });
}

function text(tree: Element[]) {
  return JSON.stringify(tree);
}

beforeEach(() => {
  harness.states = [];
  harness.mutations = [];
  harness.options = [];
  harness.role = "admin";
  harness.sessionFailure = false;
  harness.observe = false;
  harness.observeLoaded = true;
  harness.observeForNextRefetch = null;
  harness.campaigns = [];
  harness.api.mockReset().mockResolvedValue({ id: "campaign-1" });
});

describe("Hunt Studio campaign domains", () => {
  it("offers a missing-only Book campaign and carries its domain in the create request", () => {
    let tree = render();
    expect(select(tree, "Campaign domain").props.value).toBe("all");
    change(select(tree, "Campaign domain"), "book");

    tree = render();
    const type = select(tree, "Type");
    expect(type.props.value).toBe("missing");
    const typeOptions = elements(type.props.children).filter((option) => option.type === "option");
    expect(typeOptions.find((option) => option.props.value === "cutoff")?.props.disabled).toBe(
      true
    );
    expect(typeOptions.find((option) => option.props.value === "upgrade")?.props.disabled).toBe(
      true
    );
    change(type, "cutoff");
    expect(select(render(), "Type").props.value).toBe("missing");

    tree = render();
    const name = tree.find((element) => element.type === TextInput && element.props.name === "name")!;
    change(name, "Missing Book formats");
    tree = render();
    const form = tree.find((element) => element.type === "form")!;
    (form.props.onSubmit as (event: unknown) => void)({ preventDefault: vi.fn() });

    expect(harness.mutations[1]!.mutate).toHaveBeenCalledWith({
      name: "Missing Book formats",
      type: "missing",
      domain: "book",
      batchSize: 5,
      cooldownHours: 24,
    });
    expect(text(tree)).toContain("Book campaigns search missing formats only.");
  });

  it("limits Comics campaigns to missing targets and scopes the all-domain Book explanation", () => {
    let tree = render();
    expect(text(tree)).toContain(
      "All-domain missing campaigns include monitored wanted Book formats only."
    );
    change(select(tree, "Type"), "cutoff");
    tree = render();
    expect(select(tree, "Type").props.value).toBe("cutoff");
    change(select(tree, "Campaign domain"), "comics");

    tree = render();
    const type = select(tree, "Type");
    expect(type.props.value).toBe("missing");
    const options = elements(type.props.children).filter((option) => option.type === "option");
    expect(options.find((option) => option.props.value === "cutoff")?.props.disabled).toBe(true);
    expect(options.find((option) => option.props.value === "upgrade")?.props.disabled).toBe(true);
    change(type, "upgrade");
    expect(select(render(), "Type").props.value).toBe("missing");
    expect(text(render())).toContain("Comics campaigns search missing targets only.");
  });

  it("rechecks current Observe state before creating a campaign", async () => {
    render();
    harness.observeForNextRefetch = true;
    await expect(
      harness.options[1]!.mutationFn({
        name: "No late Observe write",
        type: "missing",
        domain: "book",
        batchSize: 5,
        cooldownHours: 24,
      })
    ).rejects.toThrow(/Observe/);
    expect(harness.api).not.toHaveBeenCalled();
  });

  it("keeps the legacy all-domain campaign scope as null", () => {
    let tree = render();
    expect(select(tree, "Campaign domain").props.value).toBe("all");
    const name = tree.find((element) => element.type === TextInput && element.props.name === "name")!;
    change(name, "Legacy all-domain campaign");
    tree = render();
    const form = tree.find((element) => element.type === "form")!;
    (form.props.onSubmit as (event: unknown) => void)({ preventDefault: vi.fn() });

    expect(harness.mutations[1]!.mutate).toHaveBeenCalledWith({
      name: "Legacy all-domain campaign",
      type: "missing",
      domain: null,
      batchSize: 5,
      cooldownHours: 24,
    });
  });

  it("labels campaign scope in the saved campaign list", () => {
    const base = {
      type: "missing",
      state: "active",
      batchSize: 5,
      cooldownHours: 24,
      itemsSearched: 0,
      itemsFound: 0,
      lastServicedAt: null,
    };
    harness.campaigns = [
      { ...base, id: "book-campaign", name: "Book recovery", domain: "book" },
      { ...base, id: "comics-campaign", name: "Comic issue recovery", domain: "comics" },
    ];
    const rendered = text(render());
    expect(rendered).toContain("Books");
    expect(rendered).toContain("Comics");
  });
});
