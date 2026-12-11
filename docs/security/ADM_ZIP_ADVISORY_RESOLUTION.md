# adm-zip advisory resolution

Reviewed 2026-09-20 after upgrading the resolved production dependency to `adm-zip@0.6.1`.

The root audit suppression for `GHSA-vwc7-r8mq-g2x9` (CVE-2026-76845) has been removed. The
resolved version is outside both relevant advisory ranges: `GHSA-vwc7-r8mq-g2x9` affects
`>=0.5.9 <=0.6.0`, while `GHSA-7q85-xj36-vmfc` affects `<0.6.1`. Production audit therefore
remains enabled for both advisories and reports no known vulnerabilities at the resolved version.

Mediarr uses adm-zip in the books, comics, and storage packages for archive inspection, reading
entry data, and archive creation. Server tests also use it to create fixtures. None of these
sources invokes `extractAllTo`, `extractAllToAsync`, or `extractEntryTo`, the extraction APIs
associated with the former advisory's unsafe overwrite behavior. The separate custom `extractZip`
implementation is independently protected by destination containment and exclusive-write checks.

`scripts/verify-adm-zip-api-scope.mjs` remains a defense-in-depth guard against introducing those
affected extraction APIs in application, package, or script source. Code review must also reject
computed or aliased access that would bypass a textual check.
