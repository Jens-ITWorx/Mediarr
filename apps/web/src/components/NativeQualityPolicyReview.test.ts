import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { NativeQualityPolicyReview } from "./NativeQualityPolicyReview.js";
import { readNativeQualityPolicy, type NativeQualityPolicy } from "../lib/arr-profile-translation.js";
const policy: NativeQualityPolicy = { semantics: "native-reviewed", donorParity: false, ranking: "native-default", defaultOrder: ["SD", "WEBDL-1080p", "Bluray-2160p"], unrepresentedNativeQualities: ["SD"], sourceLeaves: [{ id: 1, name: "WEB source <tag>", nativeQuality: "WEBDL-1080p", allowed: true, groupId: 9 }, { id: 2, name: "Unsupported source", nativeQuality: null, allowed: false, groupId: null }], sourceGroups: [{ id: 9, allowed: true, qualityIds: [1] }], notes: ["Captured conversion note"] };
it("shows native ranking, missing disabled qualities and leaf/group evidence without parity or raw JSON", () => {
  const html = renderToStaticMarkup(createElement(NativeQualityPolicyReview, { payload: { allowed: ["WEBDL-1080p"], translation: { qualityPolicy: policy } } }));
  expect(html).toContain("not donor-policy parity");
  expect(html).toContain("SD → WEBDL-1080p → Bluray-2160p");
  expect(html).toContain("Native qualities absent from the source and kept disabled: SD</p>");
  expect(html).toContain("WEB source &lt;tag&gt;");
  expect(html).toContain("No supported native mapping");
  expect(html).toContain("Source group #9");
  expect(html).toContain("Captured conversion note");
  expect(html).not.toContain('"semantics":');
});
it("does not invent native-policy evidence for legacy or malformed projections", () => {
  expect(renderToStaticMarkup(createElement(NativeQualityPolicyReview, { payload: { allowed: ["SD"] } }))).toBe("");
  expect(readNativeQualityPolicy({ ...policy, donorParity: true })).toBeNull();
  expect(readNativeQualityPolicy({ ...policy, ranking: "guessed" })).toBeNull();
});
