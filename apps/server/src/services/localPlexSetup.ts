import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { z } from "zod";
import { mediaServerConnectionPreviewBody } from "@mediarr/contracts/requests/integrations";

const connection = mediaServerConnectionPreviewBody.shape;
export const plexSetup = z.strictObject({
  kind: z.literal("plex"),
  url: connection.url,
  token: connection.token,
  pathMappings: z.array(connection.pathMapping.unwrap()).min(1).max(12)
    .refine(value => new Set(value.map(({ mediarrPath }) => mediarrPath)).size === value.length &&
      new Set(value.map(({ serverPath }) => serverPath)).size === value.length),
});

// A local administrator may prepare the first Plex connection in the container's private tmpfs.
// No request parameter can select a file. The token must never cross the browser boundary.
export async function readLocalPlexSetup() {
  const bytes = await readPrivateSetupFile("/dev/shm/mediarr-plex-setup.json");
  return bytes ? parseLocalPlexSetup(bytes) : null;
}

/**
 * Read a setup file a local administrator prepared in the container's private tmpfs: a regular,
 * unlinked-elsewhere file owned by this process, mode 0600 or stricter, younger than 15 minutes
 * and at most 64 KiB. Anything else reads as absent. Only literal paths are ever passed in.
 */
export async function readPrivateSetupFile(filePath: string): Promise<Buffer | null> {
  if (process.platform !== "linux" || !process.geteuid) return null;
  const file = await open(filePath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!file) return null;
  try {
    const meta = await file.stat();
    const age = Date.now() - meta.mtimeMs;
    if (!meta.isFile() || meta.uid !== process.geteuid() || (meta.mode & 0o077) !== 0 ||
        meta.nlink !== 1 || age < 0 || age > 15 * 60_000 || meta.size > 64 * 1024) return null;
    const buffer = Buffer.alloc(meta.size + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    return bytesRead === meta.size ? buffer.subarray(0, bytesRead) : null;
  } catch {
    return null;
  } finally {
    await file.close();
  }
}

export function parseLocalPlexSetup(bytes: Buffer) {
  try {
    const stage = plexSetup.parse(JSON.parse(bytes.toString("utf8")));
    const revision = createHash("sha256").update(bytes).digest("hex");
    const review = { revision, origin: new URL(stage.url).origin, pathMappings: stage.pathMappings };
    return { stage, review };
  } catch {
    return null;
  }
}
