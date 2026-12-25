import { execFile } from "node:child_process";

const bundledHelper = "/usr/local/bin/mediarr-groups";

// Keep only the wire bytes and offsets alive while waiting for the helper.
export function encodeGroups(names: string[], fold: (name: string) => string) {
  if (!names.length || names.length > 65536) return;
  const offsets = new Uint32Array(names.length + 1);
  const folded: string[] = [];
  let size = 0;
  for (const name of names) {
    const key = fold(name);
    if (!key || key.includes("\0") || !key.isWellFormed()) return;
    size += Buffer.byteLength(key) + 1;
    if (size > 4194304) return;
    folded.push(key);
    offsets[folded.length] = size;
  }
  const input = Buffer.alloc(size);
  for (const [index, key] of folded.entries()) input.write(key, offsets[index]!);
  return { input, offsets };
}

type Batch = NonNullable<ReturnType<typeof encodeGroups>>;

// A sorted permutation proves completeness without trusting helper paths or omissions.
export function decodeGroups({ input, offsets }: Batch, output: Buffer): Int32Array | undefined {
  const count = offsets.length - 1;
  if (output.length !== count * 4) return;
  const previous = new Int32Array(count).fill(-1);
  let last = -1;
  for (let offset = 0; offset < output.length; offset += 4) {
    const index = output.readUInt32LE(offset);
    if (index >= count) return;
    if (last >= 0) {
      const order = input.compare(
        input,
        offsets[index]!,
        offsets[index + 1]! - 1,
        offsets[last]!,
        offsets[last + 1]! - 1
      );
      if (order > 0 || (order === 0 && last >= index)) return;
      if (order === 0) previous[index] = last;
    }
    last = index;
  }
  return previous;
}

export async function rustGroups(
  binary: string,
  names: string[],
  fold: (name: string) => string,
  signal?: AbortSignal
): Promise<Int32Array | undefined> {
  if (binary !== bundledHelper) return;
  const batch = encodeGroups(names, fold);
  if (!batch) return;
  try {
    return await new Promise<Int32Array | undefined>((resolve) => {
      const child = execFile(
        bundledHelper,
        [],
        {
          encoding: "buffer",
          timeout: 3000,
          killSignal: "SIGKILL",
          signal,
          maxBuffer: names.length * 4,
          windowsHide: true,
          env: {},
        },
        (error, stdout) => resolve(error ? undefined : decodeGroups(batch, stdout))
      );
      child.stdin!.on("error", () => child.kill("SIGKILL"));
      child.stdin!.end(batch.input);
    });
  } catch {
    return undefined;
  }
}
