import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { videoRootPolicyMessage, videoRootPolicyMessageKeys } from "./videoRootPolicyPresentation.js";

it("presents every authored root-policy refusal code at its actual source boundary", () => {
  const paths = ["./rootMove.ts", "./renameOperations.ts", "./renamePreview.ts", "./representationAssignmentCompatibility.ts", "../../../../packages/domain/src/video-root-overrides.ts"];
  const codes = new Set(paths.flatMap((path) => [...readFileSync(new URL(path, import.meta.url), "utf8").matchAll(/"(VIDEO_ROOT_[A-Z_]+)"/g)].map((match) => match[1]!)));
  expect(codes.size).toBeGreaterThan(20);
  for (const code of codes) {
    const value = videoRootPolicyMessage(code);
    expect(value, code).toBeDefined();
    expect(value!.message).not.toContain("VIDEO_ROOT_");
    expect(value!.displayMessage?.key).toBe(videoRootPolicyMessageKeys[code as keyof typeof videoRootPolicyMessageKeys]);
  }
});

it("does not infer an application code from English, unknown values or prototype names", () => {
  for (const code of ["VIDEO_ROOT_FUTURE", "The root policy changed", "__proto__", "constructor"])
    expect(videoRootPolicyMessage(code)).toBeUndefined();
});
