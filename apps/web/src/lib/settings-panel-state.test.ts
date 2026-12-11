import { describe, expect, it } from "vitest";
import { settingsPanelSnapshot, settingsPanelTransitionBlocked, updateSettingsPanelState, type SettingsPanelState } from "./settings-panel-state.js";
describe("selected Settings workspace safety", () => {
  it("blocks hash/group/route exits but permits the same workspace's native editor anchor", () => {
    expect(settingsPanelTransitionBlocked(true, "acquisition", { pathname: "/settings", hash: "settings-group-library" })).toBe(true);
    expect(settingsPanelTransitionBlocked(true, "acquisition", { pathname: "/security", hash: "" })).toBe(true);
    expect(settingsPanelTransitionBlocked(true, "acquisition", { pathname: "/settings", hash: "download-clients" })).toBe(false);
    expect(settingsPanelTransitionBlocked(false, "acquisition", { pathname: "/settings", hash: "settings-group-library" })).toBe(false);
  });
  it("publishes only labels/flags, never credential or draft values", () => {
    const form = { dirty: true, pending: false, password: "never-retain-this", host: "/private/path" };
    expect(settingsPanelSnapshot("client:one", form)).toEqual({ family: "client:one", dirty: true, pending: false, uncertain: false });
    expect(JSON.stringify(settingsPanelSnapshot("client:one", form))).not.toContain(form.password);
  });
  it("releases known acknowledgement synchronously before the closing editor unmounts", () => {
    let state: ReadonlyMap<string, SettingsPanelState> = new Map();
    state = updateSettingsPanelState(state, "write", settingsPanelSnapshot("client:one", { pending: true }));
    state = updateSettingsPanelState(state, "write", settingsPanelSnapshot("client:one", {}));
    state = updateSettingsPanelState(state, "write", null);
    expect(state.size).toBe(0);
  });
  it("retains an issued/unknown owner across cleanup without clearing another editor's draft", () => {
    let state: ReadonlyMap<string, SettingsPanelState> = new Map();
    state = updateSettingsPanelState(state, "write", settingsPanelSnapshot("client:one", { pending: true }));
    expect(updateSettingsPanelState(state, "write", null)).toBe(state);
    state = updateSettingsPanelState(state, "write", settingsPanelSnapshot("client:one", { uncertain: true }));
    state = updateSettingsPanelState(state, "draft", settingsPanelSnapshot("client:two", { dirty: true }));
    state = updateSettingsPanelState(state, "draft", null);
    expect(state.size).toBe(1);
    expect(state.get("write")?.uncertain).toBe(true);
    expect(updateSettingsPanelState(state, "write", null)).toBe(state);
  });
});
