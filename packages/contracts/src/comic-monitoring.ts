import { z } from "zod";

export const comicMonitoringSchema = z.object({ issue: z.boolean(), series: z.boolean(), effective: z.boolean() }).strict()
  .refine(value => value.effective === (value.issue && value.series));
export const comicIssueMonitoringChangeSchema = z.object({
  expectedMonitored: z.boolean(), expectedSeriesMonitored: z.boolean(), monitored: z.boolean(),
}).strict();
export const comicIssueMonitoringResultSchema = z.object({
  ok: z.literal(true), issueId: z.string().uuid(), seriesId: z.string().uuid(),
  monitored: z.boolean(), monitoring: comicMonitoringSchema,
}).strict().refine(value => value.monitored === value.monitoring.issue);
export type ComicMonitoring = z.infer<typeof comicMonitoringSchema>;
