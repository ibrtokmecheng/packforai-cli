// The document types the PackForAI API accepts (`supportedFileTypes` on the server).
export const SUPPORTED_EXTENSIONS = ["pdf", "docx", "pptx", "xlsx", "csv", "json"];
export const SUPPORTED_TYPES_TEXT = "PDF, DOCX, PPTX, XLSX, CSV or JSON";

// The largest file any PackForAI plan accepts (`maxSupportedFileSize` on the server: 50 MB). The API applies tighter
// limits of its own (30 MB per API upload, 10 MB on the free plan) and explains them. This one only bounds what is read
// or downloaded here, so it must never be smaller than what the server accepts.
export const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;

/** An input this tool refuses to read, download or upload. The message is safe to print. */
export class InputRejectedError extends Error {}

export function tooLargeMessage(maxBytes) {
  return `The document is larger than the ${Math.floor(maxBytes / (1024 * 1024))} MB limit. Use a smaller file or split it.`;
}
