import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  deleteNotificationsWebpushSubscriptionsByIdParamsSchema,
  putNotificationsWebpushBodySchema,
  subscriptionBody,
} from "@mediarr/contracts/requests/webPush";
import type { FastifyInstance } from "fastify";
import type { z } from "zod";
import { authorizeAction, isRoleAuthorized, requireAdmin } from "../plugins/auth.js";
import { NOTIFICATION_VIEW_ACTION } from "../services/notificationVisibility.js";
import type { Runtime } from "../services/runtime.js";

/**
 * Web Push (master TODO 330). The global switch is admin configuration; subscriptions belong to the
 * signed-in user and are managed only by that user. Subscribing needs the role that can see
 * notifications in the app — a push is only ever delivered for an incident its user could see.
 * Every mutation here sits under the guarded /api prefix (deny-all closes them like any other
 * notification-channel setting).
 */

export function registerWebPushRoutes(app: FastifyInstance, runtime: Runtime): void {
  app.get("/notifications/webpush", { schema: { tags: ["notifications"] } }, async (req) => {
    const user = authorizeAction(req, "READ_SEARCH");
    const status = await runtime.webPush.status();
    const isAdmin = user.role === "admin";
    return {
      enabled: status.enabled,
      publicKey: status.publicKey,
      canSubscribe: status.enabled && isRoleAuthorized(user.role, NOTIFICATION_VIEW_ACTION),
      ...(isAdmin ? { contact: status.contact, keysSealed: status.sealed } : {}),
    };
  });

  app.put(
    "/notifications/webpush",
    {
      schema: {
        body: putNotificationsWebpushBodySchema,
        tags: ["notifications"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const body = req.body as { enabled: boolean; contact?: string | null };
      await runtime.webPush.setEnabled(body.enabled, body.contact);
      await runtime.events.append("notifications.targets.changed", { payload: { id: "webpush" } });
      const status = await runtime.webPush.status();
      return { enabled: status.enabled, publicKey: status.publicKey, contact: status.contact };
    }
  );

  // Listing and removing your own devices stays possible after a role change (nothing is pushed then).
  app.get(
    "/notifications/webpush/subscriptions",
    { schema: { tags: ["notifications"] } },
    async (req) => {
      const user = authorizeAction(req, "READ_SEARCH");
      return { subscriptions: await runtime.webPush.list(user.id) };
    }
  );

  app.post(
    "/notifications/webpush/subscriptions",
    { schema: { body: subscriptionBody, tags: ["notifications"] } },
    async (req, reply) => {
      const user = authorizeAction(req, NOTIFICATION_VIEW_ACTION);
      const body = req.body as z.infer<typeof subscriptionBody>;
      const label = body.label ?? null;
      const result = await runtime.webPush.subscribe(user.id, body.subscription, label);
      reply.code(201);
      return result;
    }
  );

  app.delete(
    "/notifications/webpush/subscriptions/:id",
    {
      schema: {
        params: deleteNotificationsWebpushSubscriptionsByIdParamsSchema,
        tags: ["notifications"],
      },
    },
    async (req) => {
      const user = authorizeAction(req, "READ_SEARCH");
      const { id } = req.params as { id: string };
      if (!(await runtime.webPush.unsubscribe(user.id, id)))
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.subscription_not_found_5d39ee05bb"),
          404
        );
      return { id, deleted: true };
    }
  );

  app.post("/notifications/webpush/test", { schema: { tags: ["notifications"] } }, async (req) => {
    const user = authorizeAction(req, NOTIFICATION_VIEW_ACTION);
    const grant = await runtime.effectBroker.authorize("EXTERNAL_MUTATION", "notifications.test");
    if (!grant.granted)
      throw new AppError(
        ErrorCode.EFFECT_DENIED,
        grant.reason ?? "external delivery is suppressed in the current runtime mode",
        503
      );
    return runtime.webPush.sendTest(user.id);
  });
}
