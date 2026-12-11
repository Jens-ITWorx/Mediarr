import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { isAdultRootId, privacyScope } from "../services/adultScope.js";
import { connectionHealthHistory } from "../services/connectionHealthHistory.js";
import { configuredHosts, runSelfTest, type SelfTestReport } from "../services/startupSelfTest.js";
import type { Runtime } from "../services/runtime.js";

/**
 * FE075 (health history per connection) and FE077 (self-test after each start). Both reads are
 * administrator-only and read-only; the self-test runs once shortly after start and again only
 * when an administrator asks (still read-only probes, so it is a GET).
 */
export function registerSystemDiagnosticsRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime,
  options: { dataDir: string; startupDelayMs?: number }
): void {
  let report: Promise<SelfTestReport> | null = null;
  const run = (trigger: "startup" | "manual") =>
    (report = (async () =>
      runSelfTest({
        db,
        roots: runtime.workbench.roots(),
        dataDir: options.dataDir,
        hosts: await configuredHosts(db).catch(() => []),
        trigger,
      }))());
  const timer = setTimeout(() => {
    if (!report) void run("startup").catch(() => (report = null));
  }, options.startupDelayMs ?? 5_000);
  timer.unref?.();
  app.addHook("onClose", async () => clearTimeout(timer));

  const selfTestQuery = z.object({ rerun: z.enum(["1"]).optional() }).strict();
  app.get("/system/self-test", { schema: { tags: ["system"], querystring: selfTestQuery } }, async (req) => {
    requireAdmin(req);
    const { rerun } = selfTestQuery.parse(req.query);
    const { adult } = await privacyScope(req, db);
    const current = await (rerun || !report ? run(rerun ? "manual" : "startup") : report).catch(() => run("manual"));
    // the adult library root is named only inside the adult privacy scope
    return adult
      ? current
      : {
          ...current,
          checks: current.checks.map((check) => ({
            ...check,
            items: check.items.filter((item) => !item.rootId || !isAdultRootId(item.rootId)),
          })),
        };
  });

  app.get("/system/health-history", { schema: { tags: ["system"] } }, async (req) => {
    requireAdmin(req);
    return connectionHealthHistory(db);
  });
}
