import type { FastifyInstance } from "fastify";
import type { Db } from "@mediarr/database";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { z } from "zod";
import type { Runtime } from "../services/runtime.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { requireAdmin } from "../plugins/auth.js";
import { LetterboxdDiary } from "../services/letterboxdDiary.js";

export function registerLetterboxdDiaryRoutes(app: FastifyInstance, db: Db, runtime: Pick<Runtime, "authorizeDatabaseMutation">) {
  const diary = new LetterboxdDiary();
  const previewBody = z.object({ csv: z.string().min(1).max(2 * 1024 * 1024), kind: z.enum(["diary", "watched", "ratings"]) }).strict();
  app.post("/migration/letterboxd/preview", { bodyLimit: 3 * 1024 * 1024, schema: { body: previewBody, tags: ["migration"] } }, async req => {
    const scope = await currentAdminReadScope(req, db);
    const body = previewBody.parse(req.body);
    const result = await diary.preview(db, body.csv, scope.key, body.kind);
    if ((await currentAdminReadScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Diary read authority changed", 403);
    return result;
  });
  const applyBody = z.object({ previewToken: z.uuid(), movieIds: z.array(z.uuid()).min(1).max(1000) }).strict();
  app.post("/migration/letterboxd/apply", { schema: { body: applyBody, tags: ["migration"] } }, async req => {
    const actor = requireAdmin(req), scope = await currentAdminReadScope(req, db), body = applyBody.parse(req.body);
    return diary.apply(db, body.previewToken, body.movieIds, scope.key, actor.id, currentAdminDatabaseWrite(req, runtime, "letterboxd.diary.import"));
  });
}
