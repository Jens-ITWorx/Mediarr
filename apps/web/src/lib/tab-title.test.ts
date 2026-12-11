import { describe, expect, it } from "vitest";
import { classifyLiveEvent, TabTitleNotifier } from "./tab-title.js";

describe("background tab title (OP123)", () => {
  it("recognizes finished imports and new problems", () => {
    expect(classifyLiveEvent(JSON.stringify({ type: "import.completed", payload: { title: "Dune" } }))).toEqual({ kind: "imported", title: "Dune" });
    expect(classifyLiveEvent({ type: "import.completed", payload: {} })).toEqual({ kind: "imported", title: null });
    expect(classifyLiveEvent({ type: "grab.failed" })).toEqual({ kind: "problem" });
    expect(classifyLiveEvent({ type: "attention.raised" })).toEqual({ kind: "problem" });
    expect(classifyLiveEvent({ type: "download.progress" })).toBeNull();
    expect(classifyLiveEvent("not json")).toBeNull();
  });

  it("changes the title only while hidden and restores it when visible", () => {
    const doc = { title: "Mediarr", hidden: false };
    const notifier = new TabTitleNotifier(doc);
    notifier.note({ type: "grab.failed" });
    expect(doc.title).toBe("Mediarr");
    doc.hidden = true;
    notifier.note({ type: "import.completed", payload: { title: "Dune" } });
    expect(doc.title).toBe("✓ Dune imported");
    notifier.note({ type: "grab.failed" });
    notifier.note({ type: "import.failed" });
    expect(doc.title).toBe("! 2 problems");
    // a later import does not hide the problems
    notifier.note({ type: "import.completed", payload: { title: "Arrival" } });
    expect(doc.title).toBe("! 2 problems");
    doc.hidden = false;
    notifier.restore();
    expect(doc.title).toBe("Mediarr");
  });
});
