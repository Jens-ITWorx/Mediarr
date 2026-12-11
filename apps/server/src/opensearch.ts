import type { FastifyInstance } from "fastify";

/**
 * SN052: an OpenSearch description, so a browser can offer Mediarr as a search engine ("mediarr",
 * Tab, "dune"). The search lands on Start with `?palette=dune`, which opens the command palette
 * with that query. The description holds no data, only this server's own address.
 */
const XML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };

function xml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => XML_ESCAPES[char]!);
}

/** The origin a description may name: http(s) with a plain host (and port); anything else is refused. */
export function openSearchOrigin(protocol: string, host: string | undefined): string | null {
  if (protocol !== "http" && protocol !== "https") return null;
  if (!host || !/^[A-Za-z0-9.-]+(:\d{1,5})?$|^\[[0-9A-Fa-f:.]+\](:\d{1,5})?$/.test(host)) return null;
  return `${protocol}://${host}`;
}

export function openSearchDescription(origin: string): string {
  const base = xml(origin);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/" xmlns:moz="http://www.mozilla.org/2006/browser/search/">',
    "  <ShortName>Mediarr</ShortName>",
    "  <Description>Search your Mediarr library</Description>",
    "  <InputEncoding>UTF-8</InputEncoding>",
    `  <Image type="image/svg+xml">${base}/icon.svg</Image>`,
    `  <Url type="text/html" method="get" template="${base}/?palette={searchTerms}"/>`,
    `  <moz:SearchForm>${base}/</moz:SearchForm>`,
    "</OpenSearchDescription>",
    "",
  ].join("\n");
}

export function registerOpenSearchRoute(app: FastifyInstance): void {
  app.get("/opensearch.xml", { schema: { hide: true } }, async (req, reply) => {
    const origin = openSearchOrigin(req.protocol, req.host);
    if (!origin) {
      reply.code(404);
      return { error: "not found" };
    }
    reply.type("application/opensearchdescription+xml; charset=utf-8").header("cache-control", "no-cache");
    return openSearchDescription(origin);
  });
}