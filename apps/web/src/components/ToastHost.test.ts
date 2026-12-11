import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../i18n/messages.js", () => ({ t: (key: string) => key }));
const { currentToasts, dismissToast, toast, toastLifetime } = await import("./ToastHost.js");

afterEach(() => { for (const item of currentToasts()) dismissToast(item.id); });

describe("toast queue", () => {
  it("keeps the newest three and closes one on request", () => {
    const ids = ["Een", "Twee", "Drie", "Vier"].map((title) => toast({ title }));
    expect(currentToasts().map((item) => item.title)).toEqual(["Twee", "Drie", "Vier"]);
    expect(currentToasts().every((item) => item.tone === "success")).toBe(true);
    dismissToast(ids[2]!);
    expect(currentToasts().map((item) => item.title)).toEqual(["Twee", "Vier"]);
  });
  it("keeps action toasts until explicitly dismissed", () => {
    expect(toastLifetime({ action: { label: "Undo", run: () => undefined } })).toBeNull();
    expect(toastLifetime({})).toBe(5000);
    const undo = toast({ title: "Undo operation", action: { label: "Undo", run: () => undefined } });
    for (let i = 0; i < 6; i++) toast({ title: `Notice ${i}` });
    expect(currentToasts().some((item) => item.id === undo)).toBe(true);
    dismissToast(undo);
    expect(currentToasts().some((item) => item.id === undo)).toBe(false);
  });
});
