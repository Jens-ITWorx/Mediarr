// V3-C1 (Section 3) — package-export restriction: the raw filesystem WRITE primitives
// (copyToPartial, hardlink, reflink, placePartial) are DELIBERATELY not re-exported from the public
// surface. They perform ungated byte movement and must be reached ONLY through the capability-gated
// chokepoints inside this package (executor.ts for writes, recycle.ts for restores), which import
// them from "./fsops.js" directly. Withholding them here makes an external bypass a compile error,
// not merely a lint/test failure. Only the read/identity/probe helpers are public.
export {
  quickHash,
  statIdentity,
  handoffOwnedFileHandle,
  lstatSourceIdentity,
  sourceContentSnapshot,
  sameSourceObject,
  partialPathFor,
  sameDevice,
  existingAncestor,
  freeBytes,
  caseFoldSibling,
  observeIdentityFence,
  renameNoReplaceKnownUnsupported,
  type IdentityFenceObservation,
  type RecordedIdentityEvidence,
  type StatIdentity,
  type FileObjectType,
  type SourceObjectIdentity,
} from "./fsops.js";
export * from "./topology.js";
export * from "./placement-identity.js";
export * from "./capacity.js";
export * from "./mount-boundary.js";
export * from "./relocation-support.js";
export * from "./pathmap.js";
export * from "./sidecars.js";
export * from "./rename-companions.js";
export * from "./plan.js";
export * from "./executor.js";
export * from "./interrupted-imports.js";
export * from "./recycle.js";
export * from "./internal-entries.js";
export * from "./archive.js";
export * from "./zip-memory.js";
export * from "./document-analysis.js";
export * from "./archive-guard.js";
export * from "./unpack.js";
export * from "./unpack-journal.js";
export * from "./mediatruth.js";
export * from "./duplicates.js";
export * from "./music-dedup.js";
export * from "./ownership.js";
export * from "./deletion.js";
export {
  ATTACHMENT_TABLES,
  assertDeletionTargetExclusive,
  DeletionTargetConflict,
  hasOtherDeletionTargetReferences,
  hasCanonicalFileReferences,
  hasOtherAudiobookPartReferences,
  hasOtherMusicRenditionReferences,
  lockDeletionFileAsset,
  withPresentFileBinding,
  type AttachmentDomain,
  type DeletionTargetWitness,
} from "./deletion-target.js";
export * from "./payload-guard.js";
export * from "./quarantine.js";
export * from "./target-containment.js";
export * from "./music-rename-proof.js";
export * from "./music-receipt-chain.js";
export * from "./music-audio-inspection.js";
export * from "./import-journal-proof.js";
export * from "./domain-import-completion.js";
export * from "./staged-derivations.js";
export * from "./flac-preservation.js";
export * from "./flac-title-copy.js";
export * from "./mp3-preservation.js";
export * from "./mp3-tag-copy.js";
