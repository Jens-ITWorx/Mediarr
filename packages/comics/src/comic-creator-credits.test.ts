import path from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import AdmZip from "adm-zip";
import { afterEach, expect, it } from "vitest";
import { parseComicCreatorLabels, readComicCreatorLabels } from "./archive.js";
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
it("OM072 preserves literal creator labels and XML entities without name splitting or artist inference", () => {
  expect(
    parseComicCreatorLabels(
      "<ComicInfo><Writer>Doe, Jane &amp; Smith</Writer><Penciller>Élodie</Penciller><Inker>Other</Inker></ComicInfo>"
    )
  ).toEqual({
    state: "known",
    labels: [
      { role: "writer", label: "Doe, Jane & Smith" },
      { role: "penciller", label: "Élodie" },
    ],
  });
  for (const xml of [
    "<ComicInfo><Writer>A</Writer><Writer>B</Writer></ComicInfo>",
    '<!DOCTYPE ComicInfo [<!ENTITY x "inferred">]><ComicInfo><Writer>&x;</Writer></ComicInfo>',
    "<ComicInfo><Writer><Name>Other</Name></Writer></ComicInfo>",
    "<ComicInfo><Writer>Unclosed",
  ])
    expect(parseComicCreatorLabels(xml)).toEqual({ state: "unreadable", labels: [] });
});
it("OM072 selected archive refuses multiple ComicInfo entries instead of assigning the first maker", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "mediarr-comic-makers-"));
  dirs.push(dir);
  const file = path.join(dir, "issue.cbz"),
    zip = new AdmZip();
  zip.addFile("page.jpg", Buffer.from("fixture"));
  zip.addFile("ComicInfo.xml", Buffer.from("<ComicInfo><Writer>A</Writer></ComicInfo>"));
  zip.addFile("nested/ComicInfo.xml", Buffer.from("<ComicInfo><Writer>B</Writer></ComicInfo>"));
  await writeFile(file, zip.toBuffer());
  expect(await readComicCreatorLabels(file)).toEqual({ state: "unreadable", labels: [] });
  const controller = new AbortController();
  controller.abort();
  await expect(readComicCreatorLabels(file, controller.signal)).rejects.toThrow();
});
