// Shared registered-root and journal target fences retain the existing Workbench API.
export {
  WorkbenchPathError,
  isWithin,
  realPathAllowingMissing,
  captureTargetContainment,
  verifyTargetContainment,
  containPath,
  containWritablePath,
  type RootKind,
  type RegisteredRoot,
  type ContainmentCode,
  type ContainedPath,
  type TargetContainmentEvidence,
} from "@mediarr/storage";
