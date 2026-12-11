/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const subscriptionBody = z.object({
  subscription: z.object({
    endpoint: z.string().min(1).max(2048),
    expirationTime: z.number().nullable().optional(),
    keys: z.object({
      p256dh: z.string().min(1).max(200),
      auth: z.string().min(1).max(100),
    }),
  }),
  label: z.string().max(120).nullable().optional(),
});

export const contactSchema = z
  .string()
  .max(200)
  .regex(
    /^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/,
    "contact must be a mailto: address or an https URL"
  );

export const deleteNotificationsWebpushSubscriptionsByIdParamsSchema = z.object({
  id: z.string().uuid(),
});

export const putNotificationsWebpushBodySchema = z.object({
  enabled: z.boolean(),
  contact: contactSchema.nullable().optional(),
});
