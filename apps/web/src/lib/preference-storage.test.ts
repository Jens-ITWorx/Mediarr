import { afterEach, expect, it, vi } from "vitest";
import { setUiLocale } from "../i18n/locale.js";
import { setDataSaverChoice } from "./data-saver.js";

afterEach(() => vi.unstubAllGlobals());
it("reports blocked storage without reloading or claiming the choice was saved", () => {
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  vi.stubGlobal("localStorage", { setItem: () => { throw new Error("blocked"); }, removeItem: () => { throw new Error("blocked"); } });
  expect(setUiLocale("nl")).toBe(false);
  expect(setDataSaverChoice("on")).toBe(false);
  expect(setDataSaverChoice("auto")).toBe(false);
  expect(reload).not.toHaveBeenCalled();
});
it("reloads only after successfully storing the requested preference", () => {
  const reload = vi.fn();
  const setItem = vi.fn();
  const removeItem = vi.fn();
  vi.stubGlobal("location", { reload });
  vi.stubGlobal("localStorage", { setItem, removeItem });
  expect(setUiLocale("nl")).toBe(true);
  expect(setItem).toHaveBeenCalledWith("mediarr.locale", "nl");
  expect(setDataSaverChoice("on")).toBe(true);
  expect(setDataSaverChoice("auto")).toBe(true);
  expect(reload).toHaveBeenCalledTimes(3);
  expect(removeItem).toHaveBeenCalledOnce();
});
