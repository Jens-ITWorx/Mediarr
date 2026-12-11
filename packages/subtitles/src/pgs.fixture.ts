/** Synthetic PGS stream builders shared by the OCR tests (TODO 184). */
/** Build one PGS segment: "PG", PTS, DTS, type, size, payload. */
export function segment(type: number, ptsMs: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(13);
  header.write("PG", 0, "ascii");
  header.writeUInt32BE(ptsMs * 90, 2);
  header.writeUInt32BE(0, 6);
  header[10] = type;
  header.writeUInt16BE(payload.length, 11);
  return Buffer.concat([header, payload]);
}

export function pcs(objects: { id: number; x: number; y: number }[]): Buffer {
  const body = Buffer.alloc(11 + objects.length * 8);
  body.writeUInt16BE(1920, 0);
  body.writeUInt16BE(1080, 2);
  body[10] = objects.length;
  objects.forEach((object, index) => {
    const at = 11 + index * 8;
    body.writeUInt16BE(object.id, at);
    body.writeUInt16BE(object.x, at + 4);
    body.writeUInt16BE(object.y, at + 6);
  });
  return body;
}

/** Palette: index 1 = white opaque text, index 2 = black outline. */
export const pds = Buffer.from([0, 0, 1, 235, 128, 128, 255, 2, 16, 128, 128, 255]);

/** A width×height object: a left half of text (index 1) and a right half of outline (index 2). */
export function ods(id: number, width: number, height: number): Buffer {
  const rows: number[] = [];
  for (let y = 0; y < height; y++) {
    const half = width / 2;
    // long colored runs: 0x00, 0xC0|hi, lo, color
    rows.push(0x00, 0xc0 | (half >> 8), half & 0xff, 1, 0x00, 0xc0 | (half >> 8), half & 0xff, 2, 0x00, 0x00);
  }
  const data = Buffer.from(rows);
  const body = Buffer.alloc(11);
  body.writeUInt16BE(id, 0);
  body[2] = 0;
  body[3] = 0xc0; // first and last fragment
  body.writeUIntBE(data.length + 4, 4, 3);
  body.writeUInt16BE(width, 7);
  body.writeUInt16BE(height, 9);
  return Buffer.concat([body, data]);
}

export const END = Buffer.alloc(0);


/** A stream with one caption per entry (each cleared at its end time). */
export function syntheticPgs(captions: { startMs: number; endMs: number }[]): Buffer {
  return Buffer.concat(
    captions.flatMap((caption) => [
      segment(0x16, caption.startMs, pcs([{ id: 0, x: 100, y: 900 }])),
      segment(0x14, caption.startMs, pds),
      segment(0x15, caption.startMs, ods(0, 40, 4)),
      segment(0x80, caption.startMs, END),
      segment(0x16, caption.endMs, pcs([])),
      segment(0x80, caption.endMs, END),
    ])
  );
}
