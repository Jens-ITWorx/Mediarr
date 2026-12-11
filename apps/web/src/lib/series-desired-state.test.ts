import { describe, expect, it } from "vitest";
import { t } from "../i18n/messages.js";
import { seriesDesiredState } from "./series-desired-state.js";

const base = { monitored: true, desiredEpisodeCount: 10, completeEpisodeCount: 10, missingEpisodeCount: 0 };

describe("seriesDesiredState (FE017)", () => {
  it("calls an ended, complete series finished with an icon", () => {
    expect(seriesDesiredState({ ...base, ended: true })).toEqual({
      tone: "info",
      label: t("seriesState.finished"),
      icon: "task_alt",
    });
  });

  it("keeps an ended series with missing episodes, or an unknown status, as before", () => {
    expect(seriesDesiredState({ ...base, ended: true, missingEpisodeCount: 2 }).tone).toBe("warning");
    expect(seriesDesiredState(base).tone).toBe("success");
    expect(seriesDesiredState({ ...base, ended: true, monitored: false }).icon).toBeUndefined();
  });
});
