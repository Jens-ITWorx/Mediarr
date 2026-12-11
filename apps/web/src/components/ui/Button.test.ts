import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { UiIcon } from "../UiIcon.js";
import { Button, ChoiceInput, FileInput, inputKeyboardDefaults, offlineBlocksButton, TextInput } from "./index.js";

// Focus, hover and touch run in a real browser: scripts/ui-foundations-acceptance.mjs
describe("Button", () => {
  it("names an icon button from its title without announcing it twice", () => {
    const html = renderToStaticMarkup(
      createElement(Button, { title: "Edit" }, createElement(UiIcon, { name: "edit" }))
    );
    expect(html).toContain('aria-label="Edit"');
    expect(html).not.toContain("aria-describedby");
  });

  it("shows a lock only when a disabled text button says why", () => {
    const lock = ">lock<";
    expect(renderToStaticMarkup(createElement(Button, { disabled: true, title: "Why" }, "Save"))).toContain(lock);
    expect(renderToStaticMarkup(createElement(Button, { disabled: true }, "Save"))).not.toContain(lock);
    expect(renderToStaticMarkup(createElement(Button, { title: "Why" }, "Save"))).not.toContain(lock);
  });

  it("reads as neutral when disabled by a fieldset, whatever the variant", () => {
    for (const variant of ["primary", "secondary", "ghost", "danger"] as const) {
      const html = renderToStaticMarkup(createElement(Button, { variant }, "Save"));
      expect(html).toContain("disabled:text-ink-3");
      expect(html).toContain("disabled:bg-transparent");
    }
  });

  it("leaves layout to a caller that sets its own display", () => {
    expect(renderToStaticMarkup(createElement(Button, { className: "hidden md:flex" }, "Save"))).not.toContain("inline-flex");
    expect(renderToStaticMarkup(createElement(Button, { className: "whitespace-normal break-words text-left" }, "Save"))).not.toContain("inline-flex");
  });
});

describe("phone keyboards per field (MA066/MA067)", () => {
  it("gives search fields a search key without autocorrect, number fields the number pad", () => {
    expect(inputKeyboardDefaults("search", undefined)).toEqual({
      enterKeyHint: "search",
      autoCorrect: "off",
      autoCapitalize: "none",
      spellCheck: false,
    });
    expect(inputKeyboardDefaults("number", undefined)).toEqual({ inputMode: "numeric" });
    expect(inputKeyboardDefaults("number", "1")).toEqual({ inputMode: "numeric" });
    expect(inputKeyboardDefaults("number", "0.1")).toEqual({ inputMode: "decimal" });
    expect(inputKeyboardDefaults("number", "any")).toEqual({ inputMode: "decimal" });
    expect(inputKeyboardDefaults("text", undefined)).toEqual({});
  });

  it("lets a caller's own props win", () => {
    // HTML attribute names are case-insensitive; React writes some of them in camelCase.
    const html = renderToStaticMarkup(createElement(TextInput, { type: "search", spellCheck: true })).toLowerCase();
    expect(html).toContain('spellcheck="true"');
    expect(html).toContain('enterkeyhint="search"');
  });
});

describe("offline actions (MA014)", () => {
  it("blocks only opted-in primary and danger buttons while offline", () => {
    expect(offlineBlocksButton("primary", false)).toBe(false);
    expect(offlineBlocksButton("primary", false, true)).toBe(true);
    expect(offlineBlocksButton("danger", false, true)).toBe(true);
    expect(offlineBlocksButton("secondary", false, true)).toBe(false);
    expect(offlineBlocksButton("ghost", false, true)).toBe(false);
    expect(offlineBlocksButton("primary", true, true)).toBe(false);
  });
});


describe("native choice and file controls", () => {
  it("preserves selection, labels, disabled state and file refs without text-field defaults", () => {
    const change = () => {}, ref = { current: null };
    const choice = ChoiceInput({ type: "radio", id: "edition", name: "edition", value: "exact-id", checked: true, disabled: true, onChange: change });
    expect(choice.props.onChange).toBe(change);
    const html = renderToStaticMarkup(choice);
    expect(html).toContain('type="radio"');
    expect(html).toContain('name="edition"');
    expect(html).toContain('id="edition"');
    expect(html).toContain('value="exact-id"');
    expect(html).toContain('checked=""');
    expect(html).toContain('disabled=""');
    const file = FileInput({ ref, accept: ".zip,application/zip", multiple: true, onChange: change, "aria-label": "Backup" });
    expect(file.props.ref).toBe(ref);
    expect(file.props.onChange).toBe(change);
    const upload = renderToStaticMarkup(file);
    expect(upload).toContain('type="file"');
    expect(upload).toContain('accept=".zip,application/zip"');
    expect(upload).toContain('multiple=""');
    expect(upload).toContain('aria-label="Backup"');
    expect(upload).not.toContain("enterKeyHint");
    expect(upload).not.toContain('value="');
  });
});
