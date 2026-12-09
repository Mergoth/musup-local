import { extractImages, extractText, getDocumentProxy } from "unpdf";
import { appLogger } from "../appLogger.js";
import { MAX_PICTURE_BYTES } from "./mediaTypes.js";

export const MAX_PDF_EXCERPT_CHARS = 1500;
const MIN_SCAN_IMAGE_DIMENSION = 32;

export function normalizePdfExcerpt(raw: string, maxChars = MAX_PDF_EXCERPT_CHARS): string {
  const normalized = raw
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!normalized) return "";
  if (normalized.length <= maxChars) return normalized;

  const slice = normalized.slice(0, maxChars);
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace > maxChars * 0.8 ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd()}…`;
}

export async function extractPdfText(
  data: Buffer,
  options: { maxChars?: number } = {},
): Promise<string> {
  const pdf = await getDocumentProxy(new Uint8Array(data));
  try {
    const { text } = await extractText(pdf, { mergePages: true });
    return normalizePdfExcerpt(text, options.maxChars ?? MAX_PDF_EXCERPT_CHARS);
  } finally {
    await pdf.cleanup?.().catch(() => {});
  }
}

export async function extractPdfFirstPageImage(data: Buffer): Promise<Buffer | undefined> {
  const pdf = await getDocumentProxy(new Uint8Array(data));
  try {
    const images = await extractImages(pdf, 1, { format: "png" });
    const candidates = images.filter(
      (img) =>
        img.width >= MIN_SCAN_IMAGE_DIMENSION &&
        img.height >= MIN_SCAN_IMAGE_DIMENSION &&
        img.data.byteLength > 0 &&
        img.data.byteLength <= MAX_PICTURE_BYTES,
    );
    if (candidates.length === 0) return undefined;

    let best = candidates[0]!;
    for (const img of candidates.slice(1)) {
      if (img.width * img.height > best.width * best.height) {
        best = img;
      }
    }
    return Buffer.from(best.data);
  } catch (err) {
    appLogger.warn("Failed to extract page 1 image from PDF", {
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  } finally {
    await pdf.cleanup?.().catch(() => {});
  }
}
