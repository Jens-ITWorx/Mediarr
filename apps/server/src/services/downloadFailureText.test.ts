import { expect, it } from "vitest";
import { downloadFailureText } from "./downloadFailureText.js";

it("explains known failure codes and keeps the code for support", () => {
  expect(downloadFailureText("proven_absent_by_external_id")).toBe(
    "The download is not in the download client (checked by its hash), so it is safe to search again. (proven_absent_by_external_id)"
  );
  expect(downloadFailureText("stalled")).toMatch(/^The download made no progress/);
  expect(downloadFailureText("some_new_code")).toBe("some_new_code");
});
