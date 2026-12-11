import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { lstat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { unknownBookDocumentFacts, type BookDocumentFacts } from "@mediarr/books";

const MAX_PDF = 64 * 1024 * 1024;
// Existing server-owned PDF.js dependency, isolated as the cover renderer is: no URLs/scripts,
// rendering, attachments or document writes; bounded heap/input/output and hard deadline.
const INSPECTOR = String.raw`
import { open, constants } from 'node:fs/promises';
const { getDocument } = await import(process.argv[1]);
const file = await open(process.argv[2], constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
const identity = stat => ({dev:String(stat.dev),ino:String(stat.ino),size:String(stat.size),mtimeNs:String(stat.mtimeNs),ctimeNs:String(stat.ctimeNs)});
try {
  const before = await file.stat({bigint:true});
  if (!before.isFile() || before.size > 64n*1024n*1024n || before.size < 8n) throw Error('budget');
  const data = new Uint8Array(Number(before.size)); let position=0;
  while(position<data.length) { const r=await file.read(data,position,data.length-position,position); if(!r.bytesRead) throw Error('truncated'); position+=r.bytesRead; }
  if(Buffer.from(data.subarray(0,5)).toString('latin1')!=='%PDF-') throw Error('not-pdf');
  const task=getDocument({data,verbosity:0,isEvalSupported:false,useSystemFonts:false,disableFontFace:true,useWasm:false});
  let facts;
  try {
    const pdf=await task.promise; const metadata=await pdf.getMetadata();
    const filter=metadata.info?.EncryptFilterName;
    if(!Object.hasOwn(metadata.info??{},'EncryptFilterName') || !(filter===null || typeof filter==='string')) throw Error('unsupported-encryption-metadata');
    if(!Number.isSafeInteger(pdf.numPages) || pdf.numPages<=0 || pdf.numPages>10000000) throw Error('page-count');
    facts={pageCount:pdf.numPages,protection:filter===null?'clear':'encrypted'};
  } catch(error) {
    if(error?.name==='PasswordException' && (error.code===1 || error.code===2)) facts={pageCount:null,protection:'password'};
    else throw error;
  } finally { await task.destroy(); }
  const after=await file.stat({bigint:true});
  if(JSON.stringify(identity(before))!==JSON.stringify(identity(after))) throw Error('changed');
  process.stdout.write(JSON.stringify({facts,source:identity(after)}));
} finally { await file.close(); }
`;
const outputSchema = z.object({
  facts: z.object({
    pageCount: z.number().int().positive().max(10_000_000).nullable(),
    protection: z.enum(["clear", "encrypted", "password"]),
  }),
  source: z.object({
    dev: z.string(),
    ino: z.string(),
    size: z.string(),
    mtimeNs: z.string(),
    ctimeNs: z.string(),
  }),
});
export async function inspectBookPdfFacts(
  file: string,
  signal?: AbortSignal
): Promise<BookDocumentFacts> {
  signal?.throwIfAborted();
  try {
    const before = await lstat(file, { bigint: true });
    if (
      !before.isFile() ||
      before.isSymbolicLink() ||
      before.size > BigInt(MAX_PDF) ||
      before.size < 8n
    )
      return unknownBookDocumentFacts("pdf", "pdf-inspection-budget-or-source");
    const require = createRequire(import.meta.url);
    const module = pathToFileURL(require.resolve("pdfjs-dist/legacy/build/pdf.mjs")).href;
    const output = await new Promise<string>((resolve, reject) =>
      execFile(
        process.execPath,
        ["--max-old-space-size=192", "--input-type=module", "-e", INSPECTOR, module, file],
        {
          timeout: 10_000,
          killSignal: "SIGKILL",
          maxBuffer: 4096,
          windowsHide: true,
          ...(signal ? { signal } : {}),
        },
        (error, stdout) => (error ? reject(error) : resolve(stdout))
      )
    );
    const result = outputSchema.parse(JSON.parse(output));
    const after = await lstat(file, { bigint: true });
    for (const key of ["dev", "ino", "size", "mtimeNs", "ctimeNs"] as const)
      if (before[key] !== after[key] || String(after[key]) !== result.source[key])
        return unknownBookDocumentFacts("pdf", "document-source-changed");
    signal?.throwIfAborted();
    const status = result.facts.protection;
    return {
      status: "verified",
      format: "pdf",
      pageCount: result.facts.pageCount,
      pageCountSource: result.facts.pageCount === null ? null : "pdf-page-tree",
      drm:
        status === "password"
          ? { status: "detected", evidence: "pdf-password-required" }
          : status === "encrypted"
            ? { status: "detected", evidence: "pdf-encryption-filter" }
            : { status: "clear", evidence: "pdf-no-encryption-filter" },
      checkedAt: new Date().toISOString(),
      reason: status === "password" ? "pdf-password-required" : null,
    };
  } catch {
    signal?.throwIfAborted();
    return unknownBookDocumentFacts("pdf", "pdf-inspection-unavailable");
  }
}
