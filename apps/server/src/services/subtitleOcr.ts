import { execFile } from "node:child_process";

/**
 * Bitmap subtitle OCR runner (TODO 184): the image's Tesseract recognises one rendered caption.
 * Arguments are passed as an array (no shell); `--psm 6` treats the caption as a uniform text
 * block, which suits one or two subtitle lines.
 */
export function tesseractOcr(imagePath: string, language: string, signal?: AbortSignal): Promise<string> {
  if (!/^[a-z]{3}(?:_[a-z]+)?$/.test(language))
    return Promise.reject(new Error("invalid OCR language"));
  return new Promise((resolve, reject) => {
    execFile(
      process.env.MEDIARR_TESSERACT_PATH ?? "tesseract",
      [imagePath, "stdout", "-l", language, "--psm", "6"],
      { timeout: 60_000, maxBuffer: 1024 * 1024, encoding: "utf8", ...(signal ? { signal } : {}) },
      (error, stdout) => {
        if (error) reject(new Error(`tesseract failed: ${error.message.slice(0, 200)}`));
        else resolve(stdout);
      }
    );
  });
}
