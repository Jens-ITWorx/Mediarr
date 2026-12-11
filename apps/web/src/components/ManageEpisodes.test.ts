import type { ReactElement } from "react";
import type * as React from "react";
import type * as ReactQuery from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  states: [true, "all", new Set<string>()] as unknown[],
  stateIndex: 0,
  pending: false,
  mutationFn: undefined as undefined | ((action: "monitor" | "unmonitor") => Promise<unknown>),
}));

vi.mock("react", async (original) => ({
  ...(await original<typeof React>()),
  useMemo: (calculate: () => unknown) => calculate(),
  useState: (initial: unknown) => {
    const index = harness.stateIndex++;
    return [
      harness.states[index] ?? initial,
      (update: unknown) => {
        harness.states[index] =
          typeof update === "function" ? update(harness.states[index]) : update;
      },
    ];
  },
}));
vi.mock("../lib/api.js", () => ({ api: vi.fn() }));
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof ReactQuery>()),
  useMutation: (options: { mutationFn: typeof harness.mutationFn }) => {
    harness.mutationFn = options.mutationFn;
    return { mutate: vi.fn(), isPending: harness.pending, error: null };
  },
}));

import { api } from "../lib/api.js";
import {
  ManageEpisodes,
  episodeHasCurrentFile,
  episodeIsMissing,
  filterManageEpisodes,
  toggleVisibleEpisodeSelection,
  type ManageEpisode,
} from "./ManageEpisodes.js";

const ids = Array.from({ length: 501 }, (_, index) => `e${index + 1}`);

beforeEach(() => {
  harness.states = [true, "all", new Set<string>()];
  harness.stateIndex = 0;
  harness.pending = false;
  harness.mutationFn = undefined;
  vi.mocked(api).mockReset().mockResolvedValue({ ok: true });
});

type Element = ReactElement<Record<string, unknown>>;
function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as Element;
  return [element, ...elements(element.props.children)];
}
function text(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  if (!node || typeof node !== "object" || !("props" in node)) return "";
  return text((node as Element).props.children);
}
function render(episodes: ManageEpisode[], mutationsDisabled = false): Element[] {
  harness.stateIndex = 0;
  return elements(
    ManageEpisodes({
      seriesId: "series-1",
      seriesTitle: "Selected Series",
      episodes,
      mutationsDisabled,
      onChanged: vi.fn(),
    })
  );
}
function button(tree: Element[], label: string): Element {
  return tree.find((element) => "onClick" in element.props && text(element) === label)!;
}
function checkbox(tree: Element[], episodeNumber: number): Element {
  return tree.find(
    (element) =>
      element.type === "input" && element.props["aria-label"] === `Select S1E${episodeNumber}`
  )!;
}
function selectionState(tree: Element[]): string {
  return text(tree.find((element) => element.type === "span" && text(element).includes("shown")));
}

function episode(id: string, input: Partial<ManageEpisode> = {}): ManageEpisode {
  return {
    identityId: id,
    seasonNumber: 1,
    episodeNumber: Number(id.replace(/\D/g, "")) || 1,
    title: id,
    airDate: "2026-01-01",
    monitored: true,
    files: [],
    desiredState: {
      monitored: true,
      desired: true,
      missing: true,
      hasFile: false,
    },
    ...input,
  };
}

describe("ManageEpisodes helpers", () => {
  it("uses desired-state truth for missing and available filters", () => {
    const missing = episode("e1");
    const available = episode("e2", {
      desiredState: {
        monitored: true,
        desired: true,
        missing: false,
        hasFile: true,
      },
      files: [{ missing_since: null, import_quality: "WEBDL-1080p" }],
    });
    const unmonitored = episode("e3", {
      monitored: false,
      desiredState: {
        monitored: false,
        desired: false,
        missing: false,
        hasFile: false,
      },
    });

    expect(episodeIsMissing(missing)).toBe(true);
    expect(episodeHasCurrentFile(available)).toBe(true);
    expect(filterManageEpisodes([missing, available, unmonitored], "missing")).toEqual([missing]);
    expect(filterManageEpisodes([missing, available, unmonitored], "available")).toEqual([
      available,
    ]);
    expect(filterManageEpisodes([missing, available, unmonitored], "unmonitored")).toEqual([
      unmonitored,
    ]);
  });

  it("selects or clears only the currently visible episode ids", () => {
    const original = new Set(["outside"]);
    const selected = toggleVisibleEpisodeSelection(original, ["a", "b"]);
    expect([...selected].sort()).toEqual(["a", "b", "outside"]);
    const cleared = toggleVisibleEpisodeSelection(selected, ["a", "b"]);
    expect([...cleared]).toEqual(["outside"]);
    expect([...original]).toEqual(["outside"]);
  });

  it("selects the first 500 visible ids deterministically and clears them on repeat", () => {
    const original = new Set<string>();
    const selected = toggleVisibleEpisodeSelection(original, ids);
    expect([...selected]).toEqual(ids.slice(0, 500));
    expect(toggleVisibleEpisodeSelection(selected, ids).size).toBe(0);
    expect(original.size).toBe(0);
  });

  it("counts hidden selections toward capacity and retains them when clearing visible", () => {
    const original = new Set(["hidden-a", "hidden-b"]);
    const selected = toggleVisibleEpisodeSelection(original, ids);
    expect([...selected]).toEqual(["hidden-a", "hidden-b", ...ids.slice(0, 498)]);
    expect([...toggleVisibleEpisodeSelection(selected, ids)]).toEqual(["hidden-a", "hidden-b"]);
    expect([...original]).toEqual(["hidden-a", "hidden-b"]);
  });

  it("refuses a new checkbox selection at 500 while allowing removal and replacement", () => {
    const original = new Set(ids.slice(0, 500));
    expect([...toggleVisibleEpisodeSelection(original, ["e501"])]).toEqual([...original]);
    const reduced = toggleVisibleEpisodeSelection(original, ["e1"]);
    expect(reduced.size).toBe(499);
    const replaced = toggleVisibleEpisodeSelection(reduced, ["e501"]);
    expect(replaced.size).toBe(500);
    expect(replaced.has("e1")).toBe(false);
    expect(replaced.has("e501")).toBe(true);
    expect(original.has("e1")).toBe(true);
  });

  it("keeps an existing oversized selection intact until ids are explicitly removed", () => {
    const original = new Set(ids);
    expect([...toggleVisibleEpisodeSelection(original, ["new-id"])]).toEqual(ids);
    expect([...toggleVisibleEpisodeSelection(original, ["e501"])]).toEqual(ids.slice(0, 500));
    expect(original.size).toBe(501);
  });
});

describe("ManageEpisodes selection controls", () => {
  it("shows the limit, selects in episode order, and keeps selected checkboxes removable", () => {
    const episodes = ids.map((id) => episode(id)).reverse();
    let tree = render(episodes);
    (button(tree, "Select visible").props.onClick as () => void)();
    tree = render(episodes);
    expect([...(harness.states[2] as Set<string>)]).toEqual(ids.slice(0, 500));
    expect(selectionState(tree)).toContain("500 / 500 selected");
    expect(checkbox(tree, 501).props.disabled).toBe(true);
    expect(checkbox(tree, 1).props.disabled).toBe(false);
    expect(button(tree, "Monitor selected").props.disabled).toBe(false);
    (checkbox(tree, 501).props.onChange as () => void)();
    expect((harness.states[2] as Set<string>).size).toBe(500);
    (button(tree, "Clear visible").props.onClick as () => void)();
    expect((harness.states[2] as Set<string>).size).toBe(0);
  });

  it.each(["monitor", "unmonitor"] as const)(
    "refuses an oversized %s request without submitting a subset",
    async (action) => {
      harness.states[2] = new Set(ids);
      const episodes = ids.map((id) => episode(id));
      let tree = render(episodes);
      await expect(harness.mutationFn!(action)).rejects.toThrow();
      expect(api).not.toHaveBeenCalled();
      expect([...(harness.states[2] as Set<string>)]).toEqual(ids);
      expect(selectionState(tree)).toContain("501 / 500 selected");
      expect(button(tree, "Monitor selected").props.disabled).toBe(true);
      expect(button(tree, "Unmonitor selected").props.disabled).toBe(true);

      tree = render(episodes.slice(0, 500));
      await expect(harness.mutationFn!(action)).rejects.toThrow();
      expect(api).not.toHaveBeenCalled();
      expect(selectionState(tree)).toContain("501 / 500 selected");

      tree = render(episodes);
      (checkbox(tree, 501).props.onChange as () => void)();
      tree = render(episodes);
      expect(button(tree, "Monitor selected").props.disabled).toBe(false);
      await harness.mutationFn!(action);
      expect(api).toHaveBeenCalledExactlyOnceWith("/series/series-1/episodes/bulk", {
        method: "POST",
        body: JSON.stringify({ ids: ids.slice(0, 500), action }),
      });
    }
  );

  it.each([
    { selected: 0, mutationsDisabled: false, pending: false },
    { selected: 1, mutationsDisabled: true, pending: false },
    { selected: 1, mutationsDisabled: false, pending: true },
  ])("preserves empty, admin/Observe and pending action gates: %j", (input) => {
    harness.states[2] = new Set(ids.slice(0, input.selected));
    harness.pending = input.pending;
    const tree = render([episode("e1")], input.mutationsDisabled);
    expect(button(tree, "Monitor selected").props.disabled).toBe(true);
    expect(button(tree, "Unmonitor selected").props.disabled).toBe(true);
    expect(checkbox(tree, 1).props.disabled).toBe(input.pending);
  });
});
