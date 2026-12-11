import { z } from "zod";

/** External handoff only until a verified, authorized native HLTB source contract exists. */
export const gamePlaytimeSchema = z.object({
  gameId: z.uuid(), provider: z.literal("howlongtobeat"), state: z.literal("unavailable"),
  reason: z.literal("native-contract-unverified"), identityMapping: z.literal("unknown"),
  mainStoryHours: z.null(), completionistHours: z.null(),
  link: z.object({ kind: z.literal("provider-home"), url: z.literal("https://howlongtobeat.com/") }).strict(),
}).strict();
export type GamePlaytime = z.infer<typeof gamePlaytimeSchema>;
