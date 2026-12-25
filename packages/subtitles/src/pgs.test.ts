import { describe, expect, it } from "vitest";
import {
  captionsToSrt,
  captionToPgm,
  decodePgsRle,
  isPgsCodec,
  parsePgs,
  streamPgs,
  PgsParseError,
  tesseractLanguage,
} from "./pgs.js";
import { END, ods, pcs, pds, segment } from "./pgs.fixture.js";

describe("PGS decoding for OCR (TODO 184)", () => {
  it("decodes runs, end-of-line and single pixels", () => {
    // row 0: pixel 3, run of 2 × color 0, end; row 1: run of 3 × color 5, end
    const data = Buffer.from([3, 0x00, 0x02, 0x00, 0x00, 0x00, 0x83, 5, 0x00, 0x00]);
    expect([...decodePgsRle(data, 3, 2)]).toEqual([3, 0, 0, 5, 5, 5]);
  });

  it("turns display sets into timed captions with dark text on white", () => {
    const stream = Buffer.concat([
      segment(0x16, 1000, pcs([{ id: 0, x: 100, y: 900 }])),
      segment(0x14, 1000, pds),
      segment(0x15, 1000, ods(0, 40, 4)),
      segment(0x80, 1000, END),
      segment(0x16, 3500, pcs([])),
      segment(0x80, 3500, END),
      segment(0x16, 5000, pcs([{ id: 0, x: 100, y: 900 }])),
      segment(0x14, 5000, pds),
      segment(0x15, 5000, ods(0, 40, 4)),
      segment(0x80, 5000, END),
    ]);
    const captions = parsePgs(stream);
    expect(captions.map((c) => [c.startMs, c.endMs])).toEqual([
      [1000, 3500],
      [5000, null],
    ]);
    const first = captions[0]!;
    // 12 px padding around a 40×4 object
    expect([first.width, first.height]).toEqual([64, 28]);
    const at = (x: number, y: number) => first.gray[(y + 12) * first.width + x + 12];
    expect(at(0, 0)).toBe(0); // white text → ink
    expect(at(39, 0)).toBe(255); // black outline → background
    expect(first.gray[0]).toBe(255); // padding
    const pgm = captionToPgm(first);
    expect(pgm.subarray(0, 13).toString("ascii")).toBe("P5\n64 28\n255\n");
    expect(pgm.length).toBe(13 + 64 * 28);
  });

  it("paints implicit zeros, clipped runs and overlapping partial alpha without extra rows", () => {
    const object = (id: number, bytes: number[]) =>
      segment(0x15, 0, Buffer.concat([ods(id, 4, 2).subarray(0, 11), Buffer.from(bytes)]));
    const [frame] = parsePgs(
      Buffer.concat([
        segment(
          0x16,
          0,
          pcs([
            { id: 0, x: 0, y: 0 },
            { id: 1, x: 1, y: 0 },
          ])
        ),
        segment(0x14, 0, Buffer.from([0, 0, 0, 235, 0, 0, 255, 1, 235, 0, 0, 64])),
        object(0, [1, 0, 0]),
        object(1, [0, 0x89, 1, 0, 0, 2]),
        segment(0x80, 0, END),
      ])
    );
    const start = frame!.width * 12 + 12;
    expect([...frame!.gray.slice(start, start + 6)]).toEqual([191, 0, 0, 0, 191, 255]);
    expect(frame!.gray[start + frame!.width]).toBe(0);
    expect(captionToPgm(frame!).subarray(-frame!.gray.length)).toEqual(Buffer.from(frame!.gray));
  });

  it("streams across header and object boundaries and enforces the byte budget", async () => {
    const input = Buffer.concat([
      segment(0x16, 0, pcs([{ id: 0, x: 1, y: 1 }])),
      segment(0x14, 0, pds),
      segment(0x15, 0, ods(0, 40, 4)),
      segment(0x80, 0, END),
      segment(0x16, 500, pcs([])),
    ]);
    async function* split(bytes: Buffer) {
      for (const byte of bytes) yield Buffer.from([byte]);
    }
    async function collect(bytes: Buffer, limit: number) {
      const frames = [];
      for await (const frame of streamPgs(split(bytes), limit)) frames.push(frame);
      return frames;
    }
    expect(await collect(input, input.length)).toEqual(parsePgs(input));
    await expect(collect(input, input.length - 1)).rejects.toThrow(/limit/);
    await expect(collect(input.subarray(0, -1), input.length)).rejects.toThrow(/truncated/);
  });

  it("rejects malformed streams instead of guessing", () => {
    expect(() => parsePgs(Buffer.from("not a pgs stream at all"))).toThrow(PgsParseError);
    const whole = segment(0x16, 0, pcs([{ id: 0, x: 0, y: 0 }]));
    expect(() => parsePgs(whole.subarray(0, whole.length - 3))).toThrow(PgsParseError);
  });

  it("assembles SRT, drops empty captions and merges repeated fades", () => {
    const srt = captionsToSrt([
      { startMs: 1000, endMs: 2000, text: " Hello \n there " },
      { startMs: 2000, endMs: 2500, text: "Hello\nthere" },
      { startMs: 3000, endMs: 4000, text: "   " },
      { startMs: 3_723_456, endMs: null, text: "Last" },
    ]);
    expect(srt).toBe(
      "1\n00:00:01,000 --> 00:00:02,500\nHello\nthere\n\n2\n01:02:03,456 --> 01:02:07,456\nLast\n"
    );
  });

  it("maps subtitle languages to installed OCR models and knows which codecs it decodes", () => {
    expect(tesseractLanguage("nl")).toBe("nld");
    expect(tesseractLanguage("ger")).toBe("deu");
    expect(tesseractLanguage("en-US")).toBe("eng");
    expect(tesseractLanguage("ja")).toBeNull();
    expect(isPgsCodec("hdmv_pgs_subtitle")).toBe(true);
    expect(isPgsCodec("dvd_subtitle")).toBe(false);
  });
});
