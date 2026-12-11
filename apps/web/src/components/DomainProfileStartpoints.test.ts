import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { DomainStartpointFacts } from "./DomainProfileStartpoints.js";
import { AudiobookPolicyEditor } from "./AudiobookPolicyEditor.js";
it("describes M4B container evidence separately from the AAC codec and requires explicit assignment", () => {
  const html = renderToStaticMarkup(
    createElement(DomainStartpointFacts, {
      point: {
        id: "audiobook-m4b",
        domain: "audiobook",
        model: "audio-quality-profile",
        createPath: "/policy/profiles",
        name: "Book",
        audioPolicy: {
          version: 1,
          target: { version: 1, tier: "lossy", codec: "aac" },
          container: "m4b",
        },
      },
    })
  );
  expect(html).toContain("AAC audio goal");
  expect(html).toContain("not a codec");
  expect(html).toContain("Explicitly select");
  expect(html).not.toContain("<button");
});
it("shows the current container in the existing editor without offering incompatible lossy codecs", () => {
  const html = renderToStaticMarkup(
    createElement(AudiobookPolicyEditor, {
      value: { version: 1, target: { version: 1, tier: "lossy", codec: "aac" }, container: "m4b" },
      invalid: false,
      disabled: false,
      onChange: () => undefined,
    })
  );
  expect(html).toContain('value="m4b" selected=""');
  expect(html).toContain('value="aac" selected=""');
  expect(html).not.toContain('value="mp3"');
  expect(html).toContain("M4B does not identify a codec");
});
