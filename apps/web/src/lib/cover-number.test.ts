import { describe, expect, it } from "vitest";
import { coverNumber } from "./cover-number.js";

describe("comic cover number (VI047)", () => {
  it("splits a 'Series #36' title", () => {
    expect(coverNumber("Saga #36")).toEqual({ number: "#36", series: "Saga" });
    expect(coverNumber("The Walking Dead # 100")).toEqual({ number: "#100", series: "The Walking Dead" });
    expect(coverNumber("Batman #12.1")).toEqual({ number: "#12.1", series: "Batman" });
    expect(coverNumber("X-Men #1a")).toEqual({ number: "#1a", series: "X-Men" });
  });

  it("uses an explicit issue number with the series name", () => {
    expect(coverNumber("Saga", "36")).toEqual({ number: "#36", series: "Saga" });
    expect(coverNumber("Saga #36", "#36")).toEqual({ number: "#36", series: "Saga" });
  });

  it("leaves ordinary titles alone", () => {
    expect(coverNumber("Blade Runner 2049")).toBeNull();
    expect(coverNumber("#1")).toBeNull();
    expect(coverNumber("We're #1 fans")).toBeNull();
    expect(coverNumber("Saga", "  ")).toBeNull();
  });
});
