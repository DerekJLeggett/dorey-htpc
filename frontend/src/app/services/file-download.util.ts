/**
 * Save a generated file in the browser.
 *
 * Pages that build a report, a backup or a playlist all used their own copy of
 * the same anchor + object-URL dance. One helper keeps the lifetime of the
 * object URL and the anchor cleanup identical everywhere.
 */

/** A file-safe UTC stamp, e.g. `2026-12-24-08-15`, for download names. */
export function fileNameStamp(now: Date = new Date()): string {
  return now.toISOString().slice(0, 16).replace(/[:T]/g, '-');
}

/**
 * Save a Blob under `fileName`.
 *
 * Returns false when there is no browser document or object-URL support, so
 * callers can show a message instead of throwing. The URL is revoked after a
 * short delay; revoking it in the same tick can cancel the download.
 */
export function downloadBlob(blob: Blob, fileName: string): boolean {
  if (
    typeof document === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return false;
  }
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}

/** Save plain text as a file with the given MIME type. */
export function downloadText(text: string, fileName: string, mime = 'text/plain'): boolean {
  return downloadBlob(new Blob([text], { type: mime }), fileName);
}

/** Save JSON pretty-printed as one file. */
export function downloadJson(value: unknown, fileName: string): boolean {
  return downloadText(JSON.stringify(value, null, 2), fileName, 'application/json');
}
