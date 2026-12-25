import type { HealthStatus } from "@mediarr/contracts";
import type { SystemState } from "./ambient.js";

/** One answer to "what is the system doing", for the strip and the room light alike. */
export function systemState(input: {
  online: boolean;
  health: HealthStatus | "unreadable" | null;
  stationRunning: boolean;
  downloading: number;
}): SystemState {
  if (!input.online || input.health === "unreadable" || input.health === "unhealthy") return "failing";
  return input.stationRunning || input.downloading > 0 ? "running" : "rest";
}
