import type { FastifyInstance } from "fastify";
import type { Db } from "@mediarr/database";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { movieSearchWindowBody, readMovieSearchWindow, saveMovieSearchWindow } from "../services/movieSearchWindow.js";
import type { Runtime } from "../services/runtime.js";

export function registerMovieSearchWindowRoutes(app: FastifyInstance, db: Db, runtime: Pick<Runtime, "authorizeDatabaseMutation">): void {
  app.get("/movie-search-window", { schema: { tags: ["settings"] } }, async req => {
    const scope = await currentAdminReadScope(req, db), result = await readMovieSearchWindow(db);
    if ((await currentAdminReadScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current settings read scope changed.", 403);
    return result;
  });
  app.put("/movie-search-window", { schema: { body: movieSearchWindowBody, tags: ["settings"] } }, async req =>
    saveMovieSearchWindow(db, movieSearchWindowBody.parse(req.body), currentAdminDatabaseWrite(req, runtime, "movie.search-window.configure")));
}
