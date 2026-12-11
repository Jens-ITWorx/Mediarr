import { describe, expect, it } from "vitest";
import { convertArrSizePolicy } from "./arr-size-policy.js";

const leaf = (id = 7, name = "Bluray-1080p", allowed = true) => ({
  quality: { id, name },
  allowed,
});
const definition = (id = 7, name = "Bluray-1080p", values = {}) => ({
  id: id + 500,
  quality: { id, name },
  title: "Editable display label",
  minSize: 10,
  preferredSize: 20,
  maxSize: 30,
  ...values,
});
const profile = { items: [leaf()] };

describe("reviewed native Arr size policy", () => {
  it("joins canonical leaf IDs rather than definition IDs or editable titles and keeps evidence", () => {
    const result = convertArrSizePolicy(profile, [definition()]);
    expect(result.sizeLimits).toEqual({
      "Bluray-1080p": { unit: "MiB/min", min: 10, preferred: 20, max: 30 },
    });
    expect(result.evidence).toMatchObject({
      semantics: "native-reviewed",
      donorParity: false,
      definitions: [
        {
          definitionId: 507,
          definitionTitle: "Editable display label",
          quality: { id: 7, name: "Bluray-1080p" },
          minSize: 10,
        },
      ],
    });
    expect(result.notes.join(" ")).toContain("not exact Radarr/Sonarr parity");
  });
  it("preserves null and zero evidence without turning unlimited maximum into zero bytes", () => {
    for (const maxSize of [null, 0]) {
      const result = convertArrSizePolicy(profile, [
        definition(7, "Bluray-1080p", { minSize: null, preferredSize: 0, maxSize }),
      ]);
      expect(result.sizeLimits["Bluray-1080p"]).toEqual({ unit: "MiB/min", preferred: 0 });
      expect(result.evidence).toMatchObject({
        definitions: [{ minSize: null, preferredSize: 0, maxSize }],
      });
    }
    const result = convertArrSizePolicy(profile, [
      definition(7, "Bluray-1080p", { preferredSize: null }),
    ]);
    expect(result.sizeLimits["Bluray-1080p"]).toEqual({ unit: "MiB/min", min: 10, max: 30 });
    expect(result.notes.join(" ")).toContain(
      "neutral native size preference instead of larger-is-better"
    );
  });
  it("inherits group permission, excludes disabled leaves and rejects conflicting or nested permissions", () => {
    const grouped = {
      items: [
        { id: 900, allowed: true, items: [{ quality: leaf().quality }] },
        leaf(8, "DVD", false),
      ],
    };
    expect(Object.keys(convertArrSizePolicy(grouped, [definition()]).sizeLimits)).toEqual([
      "Bluray-1080p",
    ]);
    expect(() =>
      convertArrSizePolicy({ items: [{ allowed: false, items: [leaf()] }] }, [definition()])
    ).toThrow("Conflicting");
    expect(() =>
      convertArrSizePolicy({ items: [{ allowed: true, items: [{ items: [leaf()] }] }] }, [
        definition(),
      ])
    ).toThrow("Nested");
  });
  it("rejects missing, duplicate and mismatched canonical evidence", () => {
    for (const definitions of [null, [], [definition(8)], [definition(), definition()]])
      expect(() => convertArrSizePolicy(profile, definitions)).toThrow();
    expect(() => convertArrSizePolicy(profile, [definition(7, "DVD")])).toThrow("mismatch");
    expect(() => convertArrSizePolicy({ items: [leaf(), leaf()] }, [definition()])).toThrow(
      "duplicate profile"
    );
    expect(() =>
      convertArrSizePolicy({ items: [leaf(7, "BR-DISK")] }, [definition(7, "BR-DISK")])
    ).toThrow("Unsupported allowed");
  });
  it("accepts equivalent alias bounds and rejects incompatible collapsed quality policies", () => {
    const aliases = { items: [leaf(1, "DVD"), leaf(2, "DVD-R")] };
    expect(
      Object.keys(
        convertArrSizePolicy(aliases, [definition(1, "DVD"), definition(2, "DVD-R")]).sizeLimits
      )
    ).toEqual(["DVD"]);
    expect(() =>
      convertArrSizePolicy(aliases, [definition(1, "DVD"), definition(2, "DVD-R", { maxSize: 40 })])
    ).toThrow("Incompatible");
  });
  it("rejects malformed numeric types and ranges instead of coercing or dropping them", () => {
    for (const field of ["minSize", "maxSize", "preferredSize"])
      for (const value of [undefined, "20", -1, Infinity, NaN, false])
        expect(() =>
          convertArrSizePolicy(profile, [definition(7, "Bluray-1080p", { [field]: value })])
        ).toThrow("Invalid or missing");
    for (const values of [
      { minSize: 21 },
      { maxSize: 19 },
      { preferredSize: 0 },
      { minSize: 40, preferredSize: null },
    ])
      expect(() => convertArrSizePolicy(profile, [definition(7, "Bluray-1080p", values)])).toThrow(
        "minimum"
      );
  });
});
