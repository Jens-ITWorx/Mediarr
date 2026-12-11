import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  postAssistantAskBodySchema,
  putAssistantSettingsBodySchema,
} from "@mediarr/contracts/requests/assistant";
import type { Db } from "@mediarr/database";
import { EventLog } from "@mediarr/jobs";
import { SafeHttpClient } from "@mediarr/networking";
import type { FastifyInstance } from "fastify";
import { authorizeAction, requireAdmin } from "../plugins/auth.js";
import {
  adultFileAssetIds,
  adultNotFound,
  isAdultRef,
  mentionsAdult,
} from "../services/adultScope.js";
import {
  askAssistant,
  readAssistantSettings,
  writeAssistantSettings,
} from "../services/assistant.js";
import { explainResource } from "../services/resourceExplanation.js";
import type { Runtime } from "../services/runtime.js";

/**
 * Optional AI operations assistant (master TODO 360): administrators enable it with their own
 * Anthropic key and ask questions about health and one item's explanation. Answers are
 * drafts with no authority — the assistant has no tools and changes nothing.
 */
const PER_MINUTE = 10;

export function registerAssistantRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  const http = new SafeHttpClient({ allowPrivateHosts: [] });
  const recent = new Map<string, number[]>();

  app.get("/assistant/settings", { schema: { tags: ["assistant"] } }, async (req) => {
    authorizeAction(req, "READ_SEARCH");
    return readAssistantSettings(db, runtime.secretBox);
  });

  app.put(
    "/assistant/settings",
    {
      schema: {
        body: putAssistantSettingsBodySchema,
        tags: ["assistant"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const mutation = await runtime.mutationGuard.authorize("assistant.settings", "mutate");
      if (!mutation.allowed) throw new AppError(ErrorCode.EFFECT_DENIED, mutation.reason, 403);
      return writeAssistantSettings(
        db,
        runtime.secretBox,
        req.body as { enabled: boolean; apiKey?: string },
        async (trx) => {
          if (!(await runtime.authorizeDatabaseMutation(trx, "assistant.settings")))
            throw new AppError(
              ErrorCode.EFFECT_DENIED,
              applicationMessage("apiMessage.settings_changes_are_currently_disabled_8f00668329"),
              503
            );
        }
      );
    }
  );

  app.post(
    "/assistant/ask",
    {
      schema: {
        body: postAssistantAskBodySchema,
        tags: ["assistant"],
      },
    },
    async (req) => {
      // the evidence includes the admin-only health diagnoses
      const user = requireAdmin(req);
      const now = Date.now();
      const window = (recent.get(user.id) ?? []).filter((at) => now - at < 60_000);
      if (window.length >= PER_MINUTE)
        throw new AppError(
          ErrorCode.RATE_LIMITED,
          applicationMessage("apiMessage.too_many_questions_wait_a_8f13afb878"),
          429
        );
      recent.set(user.id, [...window, now]);
      const body = req.body as { question: string; resourceRef?: string };
      // The adult domain never reaches the external model, whoever asks (ADULT_DOMAIN_PLAN).
      if (isAdultRef(body.resourceRef)) throw adultNotFound();
      if (!(await readAssistantSettings(db, runtime.secretBox)).enabled)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.the_assistant_is_not_enabled_ac13a495b5"),
          400
        );
      const adultFiles = await adultFileAssetIds(db);
      const evidence: Record<string, unknown> = {
        health: (await runtime.healthCoach.diagnose()).filter(
          (diagnosis) => !mentionsAdult(diagnosis, adultFiles)
        ),
      };
      if (body.resourceRef) {
        const item = await explainResource(db, runtime, body.resourceRef).catch(() => ({
          unavailable: "this item has no explanation",
        }));
        evidence.item = mentionsAdult(item, adultFiles)
          ? { unavailable: "this item has no explanation" }
          : item;
      }
      const answer = await askAssistant({
        db,
        cipher: runtime.secretBox,
        http,
        question: body.question,
        evidence,
      });
      await new EventLog(db).append("assistant.asked", {
        ...(body.resourceRef ? { resourceRef: body.resourceRef } : {}),
        payload: {
          actorId: user.id,
          questionLength: body.question.length,
          evidence: answer.evidence,
        },
      });
      return answer;
    }
  );
}
