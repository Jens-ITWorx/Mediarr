import { applicationMessage } from "@mediarr/contracts/api-messages";
import { opendir, stat } from "node:fs/promises";
import path from "node:path";
import { AppError, ErrorCode } from "@mediarr/contracts";

type DirectoryWitness = {
  device: bigint;
  inode: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  names: string[];
};

function conflict(message: ConstructorParameters<typeof AppError>[1]): never {
  throw new AppError(ErrorCode.CONFLICT, message, 409);
}

function changed(): never {
  conflict(applicationMessage("apiMessage.the_source_directory_changed_during_267b4812f0"));
}

async function readDirectory(directory: string): Promise<DirectoryWitness> {
  const before = await stat(directory, { bigint: true });
  if (!before.isDirectory()) changed();
  const names: string[] = [];
  const entries = await opendir(directory);
  for await (const entry of entries) {
    if (names.length === 2000)
      conflict(applicationMessage("apiMessage.the_source_directory_exceeds_the_594e6b57f3"));
    names.push(entry.name);
  }
  const after = await stat(directory, { bigint: true });
  if (
    !after.isDirectory() ||
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.mtimeNs !== after.mtimeNs ||
    before.ctimeNs !== after.ctimeNs
  )
    changed();
  return {
    device: before.dev,
    inode: before.ino,
    mtimeNs: before.mtimeNs,
    ctimeNs: before.ctimeNs,
    names,
  };
}

function assertNames(filePath: string, names: string[]): void {
  const basename = path.parse(filePath).name.normalize("NFC").toLowerCase();
  for (const name of names) {
    if (/\.(cue|m3u|m3u8|pls|xspf)$/i.test(name))
      conflict(applicationMessage("apiMessage.a_music_cue_sheet_or_59c7597d15"));
    if (
      name !== path.basename(filePath) &&
      name.normalize("NFC").toLowerCase().startsWith(`${basename}.`) &&
      !/\.(jpe?g|png|webp|gif|bmp|avif|flac|mp3|m4a|aac|alac|wav|wave|aif|aiff|ogg|opus|wma|ape|dsf|dff|wv|mka)$/i.test(
        name
      )
    )
      conflict(applicationMessage("apiMessage.a_basename_matched_music_sidecar_96e136797b"));
  }
}

/** Direct review/execution callers always obtain fresh, complete evidence. */
export async function assertMusicRenameDirectory(filePath: string): Promise<void> {
  assertNames(filePath, (await readDirectory(path.dirname(filePath))).names);
}

/** One preview owns this witness; neither successful nor rejected reads escape its lifetime. */
export function createMusicRenameDirectoryReview() {
  const reads = new Map<string, Promise<DirectoryWitness>>();
  return {
    async assert(filePath: string): Promise<void> {
      const directory = path.resolve(path.dirname(filePath));
      let pending = reads.get(directory);
      if (!pending) {
        pending = readDirectory(directory);
        reads.set(directory, pending);
      }
      assertNames(filePath, (await pending).names);
    },
    async verify(): Promise<void> {
      for (const [directory, pending] of reads) {
        // A failed first read already holds every affected row; never retry it per source.
        const before = await pending.catch(() => undefined);
        if (!before) continue;
        let after: DirectoryWitness;
        try {
          after = await readDirectory(directory);
        } catch {
          changed();
        }
        if (
          before.device !== after.device ||
          before.inode !== after.inode ||
          before.mtimeNs !== after.mtimeNs ||
          before.ctimeNs !== after.ctimeNs
        )
          changed();
        const firstNames = [...before.names].sort();
        const lastNames = [...after.names].sort();
        if (
          firstNames.length !== lastNames.length ||
          firstNames.some((name, index) => name !== lastNames[index])
        )
          changed();
      }
    },
  };
}
