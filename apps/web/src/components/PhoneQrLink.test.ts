import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { PhoneQrLink } from "./PhoneQrLink.js";
it("fails closed without a current safe origin and explains that normal sign-in remains required", () => { const html = renderToStaticMarkup(createElement(PhoneQrLink, { purpose: "security" })); expect(html).toContain("No phone sign-in QR is available"); expect(html).toContain("does not start automatic or passwordless sign-in"); expect(html).not.toContain("<canvas"); });
it("preserves the existing separate notification QR entry point", () => { const html = renderToStaticMarkup(createElement(PhoneQrLink)); expect(html).toContain('aria-expanded="false"'); expect(html).not.toContain("No phone sign-in QR is available"); });
