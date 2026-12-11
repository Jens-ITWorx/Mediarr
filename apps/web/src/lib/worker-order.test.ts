import { describe, expect, it } from "vitest";
import { orderRecords, type OrderRecord } from "./worker-order.js";

describe("MA047 search and sort off the main thread", () => {
  const records: OrderRecord[] = [
    { text: "abba", keys: ["ABBA", 300] },
    { text: "beatles", keys: ["Beatles", null] },
    { text: "ac/dc", keys: ["AC/DC", 100] },
    { text: "album 10", keys: ["Album 10", 100] },
    { text: "album 9", keys: ["Album 9", 100] },
  ];

  it("filters on the lowercase text and keeps the original order without sort steps", () => {
    expect(orderRecords(records, " AL", [])).toEqual([3, 4]);
    expect(orderRecords(records, "", [])).toEqual([0, 1, 2, 3, 4]);
  });

  it("sorts numbers with unknown last in both directions, then text naturally", () => {
    // text sorts naturally ("Album 9" before "Album 10") and a descending step reverses it
    expect(orderRecords(records, "album", [{ kind: "text", dir: "asc" }])).toEqual([4, 3]);
    expect(orderRecords(records, "album", [{ kind: "text", dir: "desc" }])).toEqual([3, 4]);
    const bySize = orderRecords(
      records.map((record) => ({ text: record.text, keys: [record.keys[1]!, record.keys[0]!] })),
      "",
      [
        { kind: "number", dir: "desc" },
        { kind: "text", dir: "asc" },
      ]
    );
    expect(bySize).toEqual([0, 2, 4, 3, 1]);
    const ascending = orderRecords(
      records.map((record) => ({ text: record.text, keys: [record.keys[1]!] })),
      "",
      [{ kind: "number", dir: "asc" }]
    );
    expect(ascending).toEqual([2, 3, 4, 0, 1]);
  });
});
