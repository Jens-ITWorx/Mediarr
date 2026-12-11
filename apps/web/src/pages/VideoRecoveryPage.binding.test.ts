import { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { buildVideoRecoveryBindPayload, RecoveryTargetPicker } from "./VideoRecoveryPage.js";

type Element = ReactElement<Record<string, unknown>>;

function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as Element;
  return [element, ...elements(element.props.children)];
}

const candidate = {
  id: "candidate-e01-e02",
  rootId: "series-root",
  domain: "series" as const,
  relativePath: "The.Bear.S01E01-E02.mkv",
  fields: { season: 1, episodes: [1, 2] },
};

const targets = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    domain: "series" as const,
    label: "The Bear · S01E01 · System",
    detail: "1080p",
    available: true,
  },
  {
    id: "22222222-2222-4222-8222-222222222222",
    domain: "series" as const,
    label: "The Bear · S01E02 · Hands",
    detail: "1080p",
    available: true,
  },
];

describe("multi-episode Restore/Rebuild target selection", () => {
  it("uses explicit checkboxes and retains every selected representation", () => {
    const onChange = vi.fn();
    const tree = RecoveryTargetPicker({
      candidate,
      targets,
      selectedTargetIds: [targets[0]!.id],
      onChange,
    });
    const html = renderToStaticMarkup(tree);
    expect(html).toContain("Select exactly 2 empty episode representations");
    expect(html).toContain("S01E01–E02");

    const inputs = elements(tree).filter((element) => element.type === "input");
    expect(inputs).toHaveLength(2);
    expect(inputs.every((input) => input.props.type === "checkbox")).toBe(true);
    (inputs[1]!.props.onChange as () => void)();
    expect(onChange).toHaveBeenCalledWith([targets[0]!.id, targets[1]!.id]);
  });

  it("keeps single-file recovery single-select and sends the bounded target array", () => {
    const single = {
      ...candidate,
      id: "candidate-e01",
      relativePath: "The.Bear.S01E01.mkv",
      fields: { season: 1, episodes: [1] },
    };
    const onChange = vi.fn();
    const tree = RecoveryTargetPicker({
      candidate: single,
      targets,
      selectedTargetIds: [],
      onChange,
    });
    const inputs = elements(tree).filter((element) => element.type === "input");
    expect(inputs.every((input) => input.props.type === "radio")).toBe(true);
    (inputs[0]!.props.onChange as () => void)();
    expect(onChange).toHaveBeenCalledWith([targets[0]!.id]);

    expect(buildVideoRecoveryBindPayload(single, [targets[0]!.id])).toEqual({
      rootId: "series-root",
      relativePath: "The.Bear.S01E01.mkv",
      candidateId: "candidate-e01",
      targetIds: [targets[0]!.id],
    });
  });
});
