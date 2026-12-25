import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

const observe = vi.hoisted(() => ({ value: false }));
vi.mock("../lib/observe-mode.js", () => ({ useObserveMode: () => ({ isSuccess: true, data: { observe: observe.value } }) }));
const { MovieFollowSwitch } = await import("./MovieFollowSwitch.js");

function render(role: string, monitored: boolean) {
  const qc = new QueryClient();
  qc.setQueryData(["session"], { user: { id: "u", username: "u", role }, features: { adult: false } });
  return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(MovieFollowSwitch, { movieId: "m1", monitored })));
}

describe("movie follow switch", () => {
  it("shows the current follow state as a switch", () => {
    observe.value = false;
    const html = render("admin", true);
    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain("Follow movie");
    expect(html).not.toContain('disabled=""');
    expect(render("admin", false)).toContain('aria-checked="false"');
  });

  it("is read-only for non-administrators and in Observe", () => {
    observe.value = false;
    expect(render("user", true)).toContain('disabled=""');
    observe.value = true;
    expect(render("admin", true)).toContain('disabled=""');
  });
});
