import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { NetworkLogo } from "./NetworkLogo.js";
import { seriesNetworkLogoUrl } from "../lib/network-logo.js";

it("renders only the exact server-versioned network mark while leaving the readable network label to the hero", () => {
  const url = `/api/v1/artwork/network/9bd9f710-05f9-43b6-bc69-a8163356eac8?v=${"a".repeat(64)}`;
  expect(seriesNetworkLogoUrl(url)).toBe(url);
  for (const invalid of [
    `https://foreign.invalid${url}`,
    `${url}&target=https://foreign.invalid`,
    url.split("?")[0],
    "javascript:alert(1)",
  ]) {
    expect(seriesNetworkLogoUrl(invalid)).toBeNull();
    expect(renderToStaticMarkup(createElement(NetworkLogo, { url: invalid }))).toBe("");
  }
  const html = renderToStaticMarkup(createElement(NetworkLogo, { url }));
  expect(html).toContain('alt=""');
  expect(html).toContain('aria-hidden="true"');
  expect(html).toContain('loading="lazy"');
  expect(html).toContain("series-network-logo");
});
