import { describe, expect, it } from "vitest";
import { createDirtyActionCoordinator } from "./dirty-action-coordinator.js";

describe("one active mobile form action bar", () => {
  it("floats only the most recently edited dirty form, preserving the other inline actions", () => {
    const state = createDirtyActionCoordinator();
    state.update("first", false); state.update("second", false);
    expect(state.getSnapshot()).toEqual({ activeId: "second", count: 2 });
    state.activate("first");
    expect(state.getSnapshot()).toEqual({ activeId: "first", count: 2 });
    state.update("second", false);
    expect(state.getSnapshot().activeId).toBe("first");
  });
  it("keeps a busy form visible while other drafts are edited and releases it when settled", () => {
    const state = createDirtyActionCoordinator();
    state.update("pending", true); state.update("other", false);
    expect(state.getSnapshot().activeId).toBe("pending");
    state.update("pending", false); expect(state.getSnapshot().activeId).toBe("other");
    state.remove("other"); expect(state.getSnapshot()).toEqual({ activeId: "pending", count: 1 });
    state.remove("pending"); expect(state.getSnapshot()).toEqual({ activeId: null, count: 0 });
  });
  it("lets keyboard focus activate another form without producing two floating bars", () => {
    const state = createDirtyActionCoordinator(); state.update("first", false); state.update("second", false);
    state.activate("first"); expect(state.getSnapshot().activeId).toBe("first");
    state.activate("unknown"); expect(state.getSnapshot().activeId).toBe("first");
  });
});
