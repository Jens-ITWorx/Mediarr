import type { IID3V2 } from "jamp3";
import { MemoryWriterStream } from "jamp3/dist/lib/common/stream-writer-memory.js";
import { ID3v2Writer } from "jamp3/dist/lib/id3v2/id3v2.writer.js";
import { writeRawFrames } from "jamp3/dist/lib/id3v2/frames/id3v2.frame.write.js";

export const mp3FixturePayload = Buffer.from(
  "\xff\xfb\x90\x00Synthetic Xing/LAME and encoded payload",
  "latin1"
);
export async function mp3Fixture(version = 3, extra: IID3V2.Frame[] = [], padding = 4096) {
  const head: IID3V2.TagHeader = { ver: version, rev: 0, size: 0, valid: true };
  const definitions: IID3V2.Frame[] = [
    ...[
      ["TIT2", "Old title"],
      ["TALB", "Old album"],
      ["TRCK", "3/12"],
      ["TPOS", "1/2"],
      ["TPE1", "First / Second"],
      ["TPE2", "Album artist"],
      ["TDRC", "2020-02-03"],
    ].map(([id, text]): IID3V2.Frame => ({
      id: id!,
      value: { text: text! } as IID3V2.FrameValue.Text,
    })),
    { id: "TZZZ", value: { text: "Unrecognized text field" } as IID3V2.FrameValue.Text },
    {
      id: "PRIV",
      value: {
        id: "Synthetic owner",
        bin: Buffer.from([0, 255, 0, 10, 20]),
      } as IID3V2.FrameValue.IdBin,
    },
    {
      id: "APIC",
      value: {
        pictureType: 3,
        description: "Cover",
        mimeType: "image/jpeg",
        bin: Buffer.from([255, 216, 255, 217]),
      } as IID3V2.FrameValue.Pic,
    },
    ...extra,
  ];
  const frames = await writeRawFrames(definitions, head),
    stream = new MemoryWriterStream();
  await new ID3v2Writer().write(stream, frames, head, { paddingSize: padding });
  return Buffer.concat([stream.toBuffer(), mp3FixturePayload]);
}
