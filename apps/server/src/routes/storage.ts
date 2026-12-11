import type { StorageProbeResponse, StoragePairDiagnosisResponse } from "@mediarr/contracts/storage-topology";
import {
  putStorageTiersBodySchema,
  putStorageRecycleAutoPurgeBodySchema,
  getStorageDiagnosePairQuerySchema,
  getStorageProbeQuerySchema,
} from "@mediarr/contracts/requests/storage";
import { diagnosePair, probeDirectory } from "@mediarr/storage";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { requireAdmin } from "../plugins/auth.js";

/**
 * Storage Topology Doctor API surface (admin-only: probes touch the filesystem). The full
 * doctor workspace UI lands in M12; these endpoints already power G01/G06 diagnostics.
 */
export function registerStorageRoutes(
  app: FastifyInstance,
  /** the caller's request is passed so roots outside its privacy scope (adult) can be omitted */
  budget?: (req: FastifyRequest) => Promise<unknown>,
  setTier?: (device: string, tier: "hot" | "cold" | null) => Promise<void>,
  /** S2 — owner switch for the scheduled permanent recycle purge (default off) */
  recycleAutoPurge?: {
    read: () => Promise<{ enabled: boolean; days: number }>;
    write: (value: { enabled: boolean; days: number }) => Promise<void>;
  }
): void {
  if (recycleAutoPurge) {
    app.get("/storage/recycle-auto-purge", { schema: { tags: ["storage"] } }, async (req) => {
      requireAdmin(req);
      return recycleAutoPurge.read();
    });
    app.put(
      "/storage/recycle-auto-purge",
      {
        schema: {
          body: putStorageRecycleAutoPurgeBodySchema,
          tags: ["storage"],
        },
      },
      async (req) => {
        requireAdmin(req);
        await recycleAutoPurge.write(req.body as { enabled: boolean; days: number });
        return recycleAutoPurge.read();
      }
    );
  }
  // Storage placement & budget (TODO 357): pools by device, reserve, growth, placement advice.
  if (budget)
    app.get("/storage/budget", { schema: { tags: ["storage"] } }, async (req) => {
      requireAdmin(req);
      return budget(req);
    });
  // Hot/cold tier per pool: advice only — it changes where NEW media is suggested, never moves files.
  if (setTier)
    app.put(
      "/storage/tiers",
      {
        schema: {
          body: putStorageTiersBodySchema,
          tags: ["storage"],
        },
      },
      async (req) => {
        requireAdmin(req);
        const body = req.body as { device: string; tier: "hot" | "cold" | null };
        await setTier(body.device, body.tier);
        return { device: body.device, tier: body.tier };
      }
    );

  app.get(
    "/storage/probe",
    {
      schema: {
        querystring: getStorageProbeQuerySchema,
        tags: ["storage"],
      },
    },
    async (req): Promise<StorageProbeResponse> => {
      requireAdmin(req);
      const { path } = req.query as { path: string };
      return probeDirectory(path, { symlink: true });
    }
  );

  app.get(
    "/storage/diagnose-pair",
    {
      schema: {
        querystring: getStorageDiagnosePairQuerySchema,
        tags: ["storage"],
      },
    },
    async (req): Promise<StoragePairDiagnosisResponse> => {
      requireAdmin(req);
      const q = req.query as { source: string; target: string; preferHardlink: boolean };
      return diagnosePair(q.source, q.target, {
        preferHardlink: q.preferHardlink,
        allowReflink: true,
      });
    }
  );
}
