import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { samePosterCardProps, sameNode } from "./poster-card-props.js";

const Chip = (props: { tone: string; children: string }) => createElement("span", null, props.children);

describe("samePosterCardProps", () => {
  it("treats an inline chip with the same tone and text as unchanged", () => {
    const a = { title: "Dune", posterUrl: "/p", state: createElement(Chip, { tone: "wanted", children: "Wanted" }) };
    const b = { title: "Dune", posterUrl: "/p", state: createElement(Chip, { tone: "wanted", children: "Wanted" }) };
    expect(samePosterCardProps(a, b)).toBe(true);
  });

  it("repaints when the status, the title or the artwork changes", () => {
    const base = { title: "Dune", state: createElement(Chip, { tone: "wanted", children: "Wanted" }) };
    expect(samePosterCardProps(base, { ...base, state: createElement(Chip, { tone: "success", children: "Available" }) })).toBe(false);
    expect(samePosterCardProps(base, { ...base, title: "Dune: Part Two" })).toBe(false);
    expect(samePosterCardProps(base, { ...base, posterUrl: "/new" })).toBe(false);
  });

  it("compares nested text children", () => {
    expect(sameNode(createElement("b", null, "x"), createElement("b", null, "x"))).toBe(true);
    expect(sameNode(createElement("b", null, "x"), createElement("i", null, "x"))).toBe(false);
    expect(sameNode("a", "a")).toBe(true);
    expect(sameNode(null, undefined)).toBe(false);
  });
});
