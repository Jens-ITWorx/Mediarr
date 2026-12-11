/** Only server-written document receipts participate; ordinary/legacy media analysis is untouched. */
export interface DocumentAnalysisIdentity {
  id: string;
  path: string;
  device_id: string | null;
  inode: string | null;
  size_bytes: number | bigint | string;
  mtime: string | null;
}
const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
export function documentAnalysisIsStale(
  raw: string | null,
  current: DocumentAnalysisIdentity
): boolean {
  if (typeof raw !== "string" || raw.length > 1024 * 1024) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  const receipt = object(object(parsed)?.documentFacts);
  if (receipt?.version !== 1) return false;
  const binding = object(receipt.binding),
    source = object(receipt.source),
    facts = object(receipt.facts);
  if (
    !binding ||
    !source ||
    !facts ||
    !["verified", "unknown"].includes(String(facts.status)) ||
    facts.format !== binding.format ||
    !["epub", "pdf"].includes(String(binding.format))
  )
    return false;
  if (
    !["id", "editionId", "path", "deviceId", "inode", "mtime"].every(
      (field) => typeof binding[field] === "string" && binding[field] !== ""
    ) ||
    !["dev", "ino", "size", "mtimeNs", "ctimeNs"].every(
      (field) => typeof source[field] === "string"
    ) ||
    !Number.isSafeInteger(binding.sizeBytes) ||
    Number(binding.sizeBytes) < 0
  )
    return false;
  return (
    binding.id !== current.id ||
    binding.path !== current.path ||
    binding.deviceId !== current.device_id ||
    binding.inode !== current.inode ||
    binding.mtime !== current.mtime ||
    binding.sizeBytes !== Number(current.size_bytes)
  );
}
