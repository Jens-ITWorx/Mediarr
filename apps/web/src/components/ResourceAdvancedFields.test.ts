import { describe, expect, it } from "vitest";
import { advancedResourceChanges, type ResourcePolicy } from "./ResourceAdvancedFields.js";
const base: ResourcePolicy = {
  global: { maxConcurrent: 5, reservedInteractive: 1 },
  aging: { promoteAfterSeconds: 3600 },
  workloads: { archival: { priority: 30, concurrency: 2 } },
  pools: { disk: 1 },
  keyLimits: { "client:old": 2 },
  windows: { heavy: { start: "22:00", end: "06:00", workloads: ["archival"] } },
};
function form() {
  const data = new FormData();
  data.set("priority:archival", "50");
  return data;
}
describe("advanced resource operator changes", () => {
  it("distinguishes removed limits from zero and preserves unrelated key removals", () => {
    const data = form();
    data.set("pool:cpu", "0");
    data.append("resourceKey", "provider:tmdb");
    data.append("resourceLimit", "3");
    expect(advancedResourceChanges(data, base)).toEqual({
      workloads: { archival: { priority: 50, concurrency: null } },
      pools: { cpu: 0, disk: null, net: null, mixed: null },
      keyLimits: { "client:old": null, "provider:tmdb": 3 },
      windows: {},
    });
  });
  it("keeps overnight windows and refuses incomplete or duplicate inputs", () => {
    const data = form();
    data.set("heavyEnabled", "on");
    data.set("heavyStart", "22:00");
    data.set("heavyEnd", "06:00");
    expect(() => advancedResourceChanges(data, base)).toThrow("Select at least one");
    data.append("heavyWorkload", "archival");
    expect(advancedResourceChanges(data, base).windows).toEqual(base.windows);
    data.set("heavyEnd", "22:00");
    expect(() => advancedResourceChanges(data, base)).toThrow("different valid");
    data.delete("heavyEnabled");
    data.append("resourceKey", "client:x");
    data.append("resourceLimit", "1");
    data.append("resourceKey", "client:x");
    data.append("resourceLimit", "2");
    expect(() => advancedResourceChanges(data, base)).toThrow("Duplicate resource key");
  });
  it("A20: carries an explicit window time zone and refuses an unknown one", () => {
    const data = form();
    data.set("heavyEnabled", "on");
    data.set("heavyStart", "22:00");
    data.set("heavyEnd", "06:00");
    data.append("heavyWorkload", "archival");
    data.set("heavyTimeZone", "Europe/Brussels");
    expect(advancedResourceChanges(data, base).windows).toEqual({
      heavy: { start: "22:00", end: "06:00", workloads: ["archival"], timeZone: "Europe/Brussels" },
    });
    data.set("heavyTimeZone", "Mars/Olympus_Mons");
    expect(() => advancedResourceChanges(data, base)).toThrow("valid time zone");
  });
});
