import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HttpRequestError, type SafeHttpClient } from "@mediarr/networking";
import { mintTestCapability } from "@mediarr/effects/testing";
import { GetComicsAdapter, getComicsJobId, parseGetComicsPost, safeComicFileName } from "./getcomics.js";
import type { ClientConfig } from "./types.js";

/** GetComics built-in downloader: post parsing, mirror order, skipped challenges, on-disk state. */

const POST = "https://getcomics.org/other-comics/saga-66-2023/";
const DLS = (name: string) => `https://getcomics.org/dls/${name}`;

function postHtml(): string {
  const button = (href: string, cls: string, title: string) =>
    `<p style="text-align: center;"><div class="aio-button-center"><div class="aio-pulse"><a rel="nofollow" href="${href}" class="${cls}" title="${title}" rel="nofollow"><i class="glyphicons glyphicons-ok"></i>${title}</a></div></div>`;
  return `<html><body><section class="post-contents"><h2>The Story &#8211; Saga #66 (2023)</h2>
<p style="text-align: center;"><strong>Saga #66 (HD-Digital)</strong><br /><strong>Language :</strong> English | <strong>Year :</strong> 2023 | <strong>Size :</strong> 38 MB</p>
${button(DLS("main-hd"), "aio-red", "DOWNLOAD NOW")}
${button(DLS("terabox-hd"), "aio-blue", "TERABOX")}
${button(DLS("pixel-hd"), "aio-purple", "PIXELDRAIN")}
${button(DLS("mf-hd"), "aio-orange", "MEDIAFIRE")}
${button("https://readcomicsonline.ru/comic/saga-2012/66", "aio-red", "Read Online")}
<p style="text-align: center;"><strong>Saga #66 (SD-Digital)</strong><br /><strong>Size :</strong> 23 MB</p>
${button(DLS("main-sd"), "aio-red", "Download Now")}
${button(DLS("mega-sd"), "aio-purple", "MEGA")}
</section><section><a class="aio-red" href="https://getcomics.org/dls/outside">DOWNLOAD NOW</a></section></body></html>`;
}

interface FakeResponse {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
}

let dir: string;
let routes: Map<string, FakeResponse | (() => FakeResponse)>;
let requested: string[];
let downloaded: string[];

const http: Pick<SafeHttpClient, "request" | "downloadToFile"> = {
  async request(raw) {
    const url = raw.toString();
    requested.push(url);
    const route = routes.get(url);
    const answer = typeof route === "function" ? route() : route;
    if (!answer) throw new HttpRequestError(`unexpected ${url}`, url, 404);
    const status = answer.status ?? 200;
    if (status >= 400) throw new HttpRequestError(`HTTP ${status}`, url, status);
    const body = Buffer.from(answer.body ?? "");
    return {
      statusCode: status,
      headers: answer.headers ?? {},
      body,
      url,
      text: () => body.toString("utf8"),
      json: () => JSON.parse(body.toString("utf8")) as unknown,
    };
  },
  async downloadToFile(raw, destination) {
    const url = raw.toString();
    downloaded.push(url);
    const route = routes.get(url);
    const answer = typeof route === "function" ? route() : route;
    if (!answer) throw new HttpRequestError(`unexpected ${url}`, url, 404);
    if ((answer.status ?? 200) >= 400) throw new HttpRequestError(`HTTP ${answer.status}`, url, answer.status);
    await writeFile(destination, answer.body ?? "");
    return { statusCode: 200, headers: answer.headers ?? {}, url, bytesWritten: (answer.body ?? "").length };
  },
};

const config = (settings: Record<string, unknown> = {}): ClientConfig => ({
  id: "gc",
  name: "GetComics",
  kind: "getcomics",
  host: null,
  port: null,
  useSsl: true,
  urlBase: null,
  username: null,
  password: null,
  apiKey: null,
  category: null,
  settings: { downloadDir: dir, ...settings },
});

const redirect = (location: string): FakeResponse => ({ status: 302, headers: { location } });
const COMIC = "Rar!\u001a\u0007\u0000-comic-bytes";

function standardRoutes(): void {
  routes.set(POST, { body: postHtml() });
  routes.set(DLS("main-hd"), redirect("https://fs2.comicfiles.ru/Saga%20066%20(2023).cbr"));
  routes.set("https://fs2.comicfiles.ru/Saga%20066%20(2023).cbr", { status: 403, body: "<title>Just a moment...</title>" });
  routes.set(DLS("pixel-hd"), redirect("https://pixeldrain.com/u/NRfkrLU4"));
  routes.set("https://pixeldrain.com/api/file/NRfkrLU4/info", {
    body: JSON.stringify({ name: "Saga 066 (2023).cbr", size: COMIC.length, availability: "file_rate_limited_captcha_required", can_download: true }),
  });
  routes.set(DLS("mf-hd"), redirect("https://www.mediafire.com/file/abc/Saga_066.cbr/file"));
  routes.set("https://www.mediafire.com/file/abc/Saga_066.cbr/file", {
    body: '<a class="input popsok" aria-label="Download file" href="https://download1527.mediafire.com/key/abc/Saga+066+%282023%29+%28Digital%29.cbr" id="downloadButton" rel="nofollow">',
  });
  routes.set("https://download1527.mediafire.com/key/abc/Saga+066+%282023%29+%28Digital%29.cbr", {
    headers: { "content-type": "application/x-rar" },
    body: COMIC,
  });
}

async function settle(adapter: GetComicsAdapter, cfg: ClientConfig, id: string) {
  for (let i = 0; i < 50; i++) {
    const [job] = await adapter.getJobs(cfg, { externalIds: [id] });
    if (job && (job.state === "completed" || job.state === "failed")) return job;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("job did not settle");
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "mediarr-gc-"));
  routes = new Map();
  requested = [];
  downloaded = [];
  standardRoutes();
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("parseGetComicsPost", () => {
  it("groups mirror buttons under their variant and drops read-online and out-of-section links", () => {
    const variants = parseGetComicsPost(postHtml(), POST);
    expect(variants.map((variant) => [variant.name, variant.sizeBytes])).toEqual([
      ["Saga #66 (HD-Digital)", 38 * 1024 * 1024],
      ["Saga #66 (SD-Digital)", 23 * 1024 * 1024],
    ]);
    expect(variants[0]!.links.map((link) => link.mirror)).toEqual(["main", "unsupported", "pixeldrain", "mediafire"]);
    expect(variants[1]!.links.map((link) => [link.label, link.mirror])).toEqual([
      ["Download Now", "main"],
      ["MEGA", "unsupported"],
    ]);
  });

  it("accepts only comic file types as names", () => {
    expect(safeComicFileName("../Saga 066 (2023).cbr")).toBe("Saga 066 (2023).cbr");
    expect(() => safeComicFileName("setup.exe")).toThrow(/not accepted/);
    expect(() => safeComicFileName("Saga 066.pdf")).toThrow(/not accepted/);
    expect(() => safeComicFileName("")).toThrow();
  });
});

describe("GetComicsAdapter", () => {
  it("skips a browser-checked main server and a captcha'd PixelDrain file, then downloads from MediaFire", async () => {
    const adapter = new GetComicsAdapter(http, async () => true);
    const cfg = config({ mirrors: ["main", "pixeldrain", "mediafire"] });
    const { externalId } = await adapter.add(await mintTestCapability("ACQUISITION"), cfg, { url: POST, releaseTitle: "Saga #66 (2023)" });
    expect(externalId).toBe(getComicsJobId(POST));

    const job = await settle(adapter, cfg, externalId!);
    expect(job.state).toBe("completed");
    expect(job.contentPath).toBe(path.join(dir, externalId!));
    const jobDir = path.join(dir, externalId!);
    expect(readFileSync(path.join(jobDir, "Saga 066 (2023) (Digital).cbr"), "utf8")).toBe(COMIC);
    expect(JSON.parse(readFileSync(path.join(jobDir, ".mediarr-complete"), "utf8"))).toMatchObject({
      url: POST,
      file: "Saga 066 (2023) (Digital).cbr",
      bytes: COMIC.length,
      mirror: "mediafire",
    });
    // no partial file is left behind, and the captcha'd PixelDrain file was never fetched
    expect(readdirSync(jobDir).filter((name) => name.endsWith(".part"))).toEqual([]);
    expect(downloaded.some((url) => url.includes("pixeldrain.com/api/file/NRfkrLU4?download"))).toBe(false);
  });

  it("downloads from PixelDrain when the file needs no captcha", async () => {
    routes.set("https://pixeldrain.com/api/file/NRfkrLU4/info", {
      body: JSON.stringify({ name: "Saga 066 (2023).cbz", size: COMIC.length, availability: "", can_download: true }),
    });
    routes.set("https://pixeldrain.com/api/file/NRfkrLU4?download", { headers: { "content-type": "application/zip" }, body: `PK\u0003\u0004${COMIC.slice(4)}` });
    const adapter = new GetComicsAdapter(http, async () => true);
    const cfg = config({ mirrors: ["pixeldrain", "mediafire"] });
    const { externalId } = await adapter.add(await mintTestCapability("ACQUISITION"), cfg, { url: POST });
    const job = await settle(adapter, cfg, externalId!);
    expect(job.state).toBe("completed");
    expect(existsSync(path.join(dir, externalId!, "Saga 066 (2023).cbz"))).toBe(true);
    expect(downloaded).toEqual(["https://pixeldrain.com/api/file/NRfkrLU4?download"]);
  });

  it("skips a mirror that serves something other than a comic archive", async () => {
    routes.set("https://download1527.mediafire.com/key/abc/Saga+066+%282023%29+%28Digital%29.cbr", {
      headers: { "content-type": "application/octet-stream" },
      body: "<html>gone</html>".padEnd(COMIC.length, " "),
    });
    const adapter = new GetComicsAdapter(http, async () => true);
    const cfg = config({ mirrors: ["mediafire"] });
    const { externalId } = await adapter.add(await mintTestCapability("ACQUISITION"), cfg, { url: POST });
    const job = await settle(adapter, cfg, externalId!);
    expect(job.state).toBe("failed");
    expect(job.errorMessage).toMatch(/not a comic archive/);
    expect(readdirSync(path.join(dir, externalId!)).filter((name) => !name.startsWith(".mediarr-request"))).toEqual([]);
  });

  it("fails with every mirror's reason after repeated attempts, naming unsupported hosts", async () => {
    routes.delete("https://www.mediafire.com/file/abc/Saga_066.cbr/file");
    routes.set(DLS("main-sd"), redirect("https://fs2.comicfiles.ru/sd.cbr"));
    routes.set("https://fs2.comicfiles.ru/sd.cbr", { status: 403 });
    const adapter = new GetComicsAdapter(http, async () => true);
    const cfg = config();
    const { externalId } = await adapter.add(await mintTestCapability("ACQUISITION"), cfg, { url: POST });
    const job = await settle(adapter, cfg, externalId!);
    expect(job.state).toBe("failed");
    expect(job.errorMessage).toMatch(/captcha/);
    expect(job.errorMessage).toMatch(/browser check/);
    expect(job.errorMessage).toMatch(/not supported: TERABOX, MEGA/);
  });

  it("refuses anything but a post page of a GetComics site", async () => {
    const adapter = new GetComicsAdapter(http, async () => true);
    for (const url of [
      "https://example.org/saga-66/",
      "http://getcomics.org/other-comics/saga-66-2023/",
      DLS("main-hd"),
      "https://getcomics.org/",
      "magnet:?xt=urn:btih:abc",
    ])
      await expect(adapter.add(await mintTestCapability("ACQUISITION"), config(), { url })).rejects.toThrow(/GetComics/);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("is idempotent for the same post", async () => {
    const adapter = new GetComicsAdapter(http, async () => false);
    const first = await adapter.add(await mintTestCapability("ACQUISITION"), config(), { url: POST });
    const second = await adapter.add(await mintTestCapability("ACQUISITION"), config(), { url: POST });
    expect(second.externalId).toBe(first.externalId);
    expect(readdirSync(dir)).toEqual([first.externalId]);
  });

  it("starts nothing while downloads are not allowed or for an unscoped listing", async () => {
    let allowed = false;
    const adapter = new GetComicsAdapter(http, async () => allowed);
    const cfg = config();
    const { externalId } = await adapter.add(await mintTestCapability("ACQUISITION"), cfg, { url: POST });
    const [held] = await adapter.getJobs(cfg, { externalIds: [externalId!] });
    expect(held).toMatchObject({ state: "queued", errorMessage: "Waiting until downloads are allowed" });
    allowed = true;
    const [listed] = await adapter.getJobs(cfg);
    expect(listed!.state).toBe("queued");
    expect(requested).toEqual([]);
  });

  it("requires the matching capabilities and never deletes downloaded data on removal", async () => {
    const adapter = new GetComicsAdapter(http, async () => true);
    const cfg = config();
    await expect(adapter.add(await mintTestCapability("EXTERNAL_MUTATION"), cfg, { url: POST })).rejects.toThrow();
    const { externalId } = await adapter.add(await mintTestCapability("ACQUISITION"), cfg, { url: POST });
    await settle(adapter, cfg, externalId!);
    await expect(adapter.remove(await mintTestCapability("EXTERNAL_MUTATION"), cfg, externalId!, { deleteData: true })).rejects.toThrow(/never deletes/);
    await adapter.remove(await mintTestCapability("EXTERNAL_MUTATION"), cfg, externalId!, { deleteData: false });
    expect(await adapter.getJobs(cfg)).toEqual([]);
    expect(existsSync(path.join(dir, externalId!, "Saga 066 (2023) (Digital).cbr"))).toBe(true);
  });
});
