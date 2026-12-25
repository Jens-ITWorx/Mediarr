/**
 * HTTP/1.1 allows an absolute-form request target (`GET http://host/api/v1/x`). The router strips
 * the scheme and host before matching, but every hook reads `req.url`; without this rewrite the
 * session, effect-guard and compression hooks see a URL that does not start with `/api/` and skip
 * themselves while the protected handler still runs. Rewriting before routing gives the router and
 * every hook the same origin-form path.
 */
export function originFormTarget(url: string | undefined): string {
  if (!url) return "/";
  if (url.startsWith("/")) return singleLeadingSlash(url);
  try {
    const parsed = new URL(url);
    return singleLeadingSlash(parsed.pathname + parsed.search);
  } catch {
    // An asterisk-form or malformed target names no resource of ours.
    return "/";
  }
}

/** `//api/v1/x` names the same resource as `/api/v1/x`; left as is, the static file handler refuses it with a 500. */
function singleLeadingSlash(target: string): string {
  return target.replace(/^\/{2,}/, "/");
}
