/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const putSystemUpdatesSettingsBodySchema = z.object({
  channel: z.enum(["stable", "beta", "dev"]).optional(),
  /**
   * Where release metadata comes from. There is no built-in default: a self-hosted product
   * should not phone a vendor endpoint nobody configured, and inventing one would be a
   * privacy decision made on the operator's behalf.
   */
  manifestUrl: z.string().url().max(500).nullable().optional(),
  /** ST110: check the configured source once a day and raise a notice for a new version. */
  autoCheck: z.boolean().optional(),
});
