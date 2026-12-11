import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { WorkspaceDialog } from "./WorkspaceDialog.js";

describe("WorkspaceDialog", () => {
  it("renders nothing while closed so library toolbars stay compact", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspaceDialog, {
        open: false,
        onClose: () => undefined,
        title: "Add media",
        children: createElement("input", { type: "search", "aria-label": "hidden search" }),
      })
    );
    expect(html).toBe("");
  });

  it("renders one labelled modal workflow when opened", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspaceDialog, {
        open: true,
        onClose: () => undefined,
        title: "Subscribe to podcast",
        description: "Preview a feed before subscribing.",
        width: "xl",
        children: createElement("input", { type: "search", "aria-label": "Podcast search" }),
      })
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    // A body-level portal must not introduce a second page banner landmark.
    expect(html).not.toMatch(/<header\b|role="banner"/);
    expect(html).toContain("Subscribe to podcast");
    expect(html).toContain("Preview a feed before subscribing.");
    const descriptionId = /aria-describedby="([^"]+)"/.exec(html)?.[1];
    expect(descriptionId).toBeDefined();
    expect(html).toContain(`<p id="${descriptionId}"`);
    expect(html).toContain('aria-label="Podcast search"');
    expect(html).toContain("Close");
  });
  it.each([false, true])(
    "renders the optional close lock without changing the default (%s)",
    (closeDisabled) => {
      const html = renderToStaticMarkup(
        createElement(WorkspaceDialog, {
          open: true,
          onClose: () => undefined,
          title: "Representations",
          closeDisabled,
          children: createElement("p", null, "Track review"),
        })
      );
      expect(html.includes('disabled=""')).toBe(closeDisabled);
    }
  );
  it("keeps the original scroll-body layout without an optional footer", () => {
    const html = renderToStaticMarkup(createElement(WorkspaceDialog, {
      open: true, onClose: () => undefined, title: "Existing workflow",
      children: createElement("p", null, "Existing body"),
    }));
    expect(html).toContain("scroll-pb-20 overflow-y-auto p-4");
    expect(html).not.toContain("shrink-0 border-t border-rule p-3");
    expect(html).not.toContain("flex max-h-");
    expect(html).not.toContain("aria-describedby");
  });

  it("keeps one real explicitly associated submit control in the dialog", () => {
    const html = renderToStaticMarkup(createElement(WorkspaceDialog, {
      open: true, onClose: () => undefined, title: "Book policy", footerActive: true,
      children: createElement("form", { id: "book-policy" }, createElement("select", { name: "profile" })),
      footer: createElement("button", { type: "submit", form: "book-policy" }, "Review change"),
    }));
    expect(html.match(/form="book-policy"/g)).toHaveLength(1);
    expect(html).toContain('id="book-policy"');
    expect(html.indexOf('form="book-policy"')).toBeLessThan(html.indexOf("</section>"));
  });

});
