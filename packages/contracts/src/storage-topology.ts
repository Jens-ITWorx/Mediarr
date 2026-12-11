/** Administrator diagnostic responses; these observations never authorize a media operation. */
export interface StorageProbeResponse {
  path: string;
  exists: boolean;
  readable: boolean;
  writable: boolean;
  deviceId: string | null;
  supportsHardlink: boolean;
  supportsReflink: boolean;
  supportsAtomicRename: boolean;
  supportsNoReplacePlacement?: boolean;
  supportsSymlink: boolean | null;
  caseSensitive: boolean | null;
  freeBytes: number | null;
  totalBytes: number | null;
  filesystemType: string | null;
  warnings: string[];
}

export interface StoragePairDiagnosisResponse {
  sourceReadable: boolean;
  targetWritable: boolean;
  hardlinkTested: boolean;
  reflinkTested: boolean;
  strategyAvailable: boolean;
  sameDevice: boolean;
  hardlinkPossible: boolean;
  reflinkPossible: boolean;
  recommendedStrategy: "hardlink" | "reflink" | "copy";
  warnings: string[];
}
