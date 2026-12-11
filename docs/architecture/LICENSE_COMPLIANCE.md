# Licensing and Clean-Room Compliance

## Donor

AoNarr donor is MIT licensed. Preserve its original license in the donor snapshot and track any code actually adapted from it in normal project history/attribution as required.

## Ecosystem benchmarking

Many *Arr and adjacent projects use GPL or other licenses. Mediarr may study:
- public behavior;
- documentation;
- API contracts;
- schemas where their license permits usage;
- interoperability requirements;
- user-facing feature concepts.

Do not copy implementation code into a differently licensed Mediarr codebase without an explicit licensing decision.

## Indexer definitions

Prowlarr's definition runtime/catalog is strategically valuable, but runtime code and definition data have licensing implications. Before bundling any third-party definitions:
1. inspect repository license and per-file/data terms;
2. decide whether Mediarr license/distribution is compatible;
3. if not, support user-configured remote/import sources or a clean-room compatible schema without redistributing the data;
4. record provenance/version/hash of downloaded definitions;
5. allow rollback and signature/integrity verification where possible.

## MCP/generated design assets

Generated UI/code from design tools still requires reviewing embedded fonts, images, icons or third-party snippets. Do not ship unverified licensed assets merely because a design tool generated them.
