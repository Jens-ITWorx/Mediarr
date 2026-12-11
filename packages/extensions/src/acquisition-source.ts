import type { ApiMessageDescriptor } from "@mediarr/contracts/core";
/**
 * AcquisitionSource (master TODO 198): the shared shape every way Mediarr can obtain media takes —
 * federated indexer search (IndexedReleaseSource), peer search (PeerSearchSource), an extractor
 * (ExtractorProvider) and direct media URLs. The concrete contracts stay where they are; this
 * typed seam is what the runtime lists, explains and health-checks across them, so a new source
 * plugs in by implementing one of those contracts and describing itself here.
 */
export type AcquisitionSourceKind =
  "indexed-release" | "peer-search" | "extractor" | "direct-media";

export interface AcquisitionSource {
  readonly key: string;
  readonly kind: AcquisitionSourceKind;
  readonly displayName: string;
  readonly displayNameMessage?: ApiMessageDescriptor | undefined;
  /** resource-ref kinds this source can acquire (movie, episode, season, album, book, ...) */
  readonly resourceKinds: readonly string[];
  /** whether it is configured and usable right now (never throws) */
  available(): Promise<{ available: boolean; reason: string | null; reasonMessage?: ApiMessageDescriptor | undefined }>;
}

/** The sources able to acquire one resource ref, in registration order. */
export async function sourcesFor(
  sources: readonly AcquisitionSource[],
  resourceRef: string
): Promise<
  {
    key: string;
    kind: AcquisitionSourceKind;
    displayName: string;
    displayNameMessage?: ApiMessageDescriptor | undefined;
    reasonMessage?: ApiMessageDescriptor | undefined;
    available: boolean;
    reason: string | null;
  }[]
> {
  const kind = resourceRef.split(":")[0] ?? "";
  const matching = sources.filter((source) => source.resourceKinds.includes(kind));
  return Promise.all(
    matching.map(async (source) => {
      const state = await source.available().catch((error: unknown) => ({
        available: false,
        reason: error instanceof Error ? error.message : String(error),
      }));
      return { key: source.key, kind: source.kind, displayName: source.displayName, ...(source.displayNameMessage ? { displayNameMessage: source.displayNameMessage } : {}), ...state };
    })
  );
}
