import { createHash } from "node:crypto";
import { unlink } from "node:fs/promises";
import { z } from "zod";
import { ARR_APPS } from "./migrationSourceReadiness.js";
import { readPrivateSetupFile } from "./localPlexSetup.js";
import { sourceLocation } from "./sourceLinks.js";

export const LOCAL_SOURCE_LINKS_FILE = "/dev/shm/mediarr-source-links.json";

const pathMapping = z.strictObject({ from: z.string().min(1).max(1024), to: z.string().min(1).max(1024) });
const localSourceLinks = z.strictObject({
  links: z.array(z.strictObject({
    app: z.enum(ARR_APPS),
    url: z.url().max(512).refine((url) => /^https?:$/.test(new URL(url).protocol)),
    apiKey: z.string().regex(/^[\x21-\x7e]{1,256}$/),
    pathMappings: z.array(pathMapping).max(50).optional(),
  })).min(1).max(12),
}).refine(({ links }) => new Set(links.map(({ app, url }) => `${app}|${sourceLocation(url)}`)).size === links.length);

export type LocalSourceLinks = z.infer<typeof localSourceLinks>;

/**
 * A local administrator may prepare donor keys in the container's private tmpfs, read straight
 * from the donors' own configuration on the host. The keys never cross the browser boundary: the
 * review shows only apps and addresses, and keeping them requires the reviewed revision.
 */
export function parseLocalSourceLinks(bytes: Buffer) {
  try {
    const stage = localSourceLinks.parse(JSON.parse(bytes.toString("utf8")));
    const revision = createHash("sha256").update(bytes).digest("hex");
    const review = {
      revision,
      links: stage.links.map(({ app, url, pathMappings }) => ({
        app, location: sourceLocation(url), pathMappings: pathMappings ?? null,
      })),
    };
    return { stage, review };
  } catch {
    return null;
  }
}

export async function readLocalSourceLinks() {
  const bytes = await readPrivateSetupFile(LOCAL_SOURCE_LINKS_FILE);
  return bytes ? parseLocalSourceLinks(bytes) : null;
}

/** Remove the prepared file once its keys are sealed; a leftover expires after 15 minutes anyway. */
export async function discardLocalSourceLinks(): Promise<void> {
  await unlink(LOCAL_SOURCE_LINKS_FILE).catch(() => undefined);
}
