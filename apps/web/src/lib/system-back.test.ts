import { describe, expect, it, vi } from "vitest";
import { armSystemBack } from "./system-back.js";

function fakeWatcherClass() {
  const instances: { listeners: (() => void)[]; destroyed: boolean }[] = [];
  class FakeCloseWatcher {
    readonly state = { listeners: [] as (() => void)[], destroyed: false };
    constructor() {
      instances.push(this.state);
    }
    addEventListener(_type: "close", listener: () => void) {
      this.state.listeners.push(listener);
    }
    destroy() {
      this.state.destroyed = true;
    }
  }
  return { FakeCloseWatcher, instances };
}

describe("system back closes the open layer (MA058/SN065)", () => {
  it("closes the layer once on a back gesture on a touch device", () => {
    const { FakeCloseWatcher, instances } = fakeWatcherClass();
    const onClose = vi.fn();
    const disarm = armSystemBack(onClose, { CloseWatcher: FakeCloseWatcher, coarsePointer: () => true });
    expect(instances).toHaveLength(1);
    instances[0]!.listeners.forEach((listener) => listener());
    instances[0]!.listeners.forEach((listener) => listener());
    expect(onClose).toHaveBeenCalledTimes(1);
    disarm();
    expect(instances[0]!.destroyed).toBe(false);
  });

  it("destroys the watcher when the layer closes another way", () => {
    const { FakeCloseWatcher, instances } = fakeWatcherClass();
    const onClose = vi.fn();
    const disarm = armSystemBack(onClose, { CloseWatcher: FakeCloseWatcher, coarsePointer: () => true });
    disarm();
    expect(instances[0]!.destroyed).toBe(true);
    instances[0]!.listeners.forEach((listener) => listener());
    expect(onClose).not.toHaveBeenCalled();
  });

  it("stays out of the way on desktops and in browsers without CloseWatcher", () => {
    const { FakeCloseWatcher, instances } = fakeWatcherClass();
    armSystemBack(vi.fn(), { CloseWatcher: FakeCloseWatcher, coarsePointer: () => false });
    armSystemBack(vi.fn(), { CloseWatcher: undefined, coarsePointer: () => true });
    expect(instances).toHaveLength(0);
  });
});
