/**
 * Formatting, filename sanitization, ID generation, and Blob download utilities.
 */

const ILLEGAL_FILENAME_CHARS = /[<>:"/\\|?*\u0000-\u001F]/g;

/**
 * Formats a byte count into a compact human-readable string (e.g. "2.4 MB", "420 KB").
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }

  const units = ['B', 'KB', 'MB', 'GB'] as const;
  const k = 1024;
  let value = bytes;
  let unitIndex = 0;

  while (value >= k && unitIndex < units.length - 1) {
    value /= k;
    unitIndex += 1;
  }

  if (unitIndex === 0) {
    return `${Math.round(value)} B`;
  }

  if (unitIndex === 1 && value >= 10) {
    return `${Math.round(value)} KB`;
  }

  return `${value.toFixed(1)} ${units[unitIndex]}`;
}

/**
 * Formats pixel dimensions with a proper multiplication sign (e.g. "4032 × 3024 px").
 */
export function formatDimensions(w: number, h: number): string {
  const safeW = Number.isFinite(w) ? Math.max(0, Math.round(w)) : 0;
  const safeH = Number.isFinite(h) ? Math.max(0, Math.round(h)) : 0;
  return `${safeW} × ${safeH} px`;
}

/**
 * Removes the trailing file extension from a filename while preserving inner dots.
 */
export function stripExtension(filename: string): string {
  const trimmed = filename.trim();
  const lastDot = trimmed.lastIndexOf('.');
  if (lastDot <= 0) {
    return trimmed;
  }
  return trimmed.slice(0, lastDot);
}

/**
 * Sanitizes a user-supplied document name and guarantees the requested extension.
 */
export function ensureExtension(
  name: string,
  ext: '.pdf' | '.docx',
  fallbackBase: string,
): string {
  const cleanedInput = name
    .replace(ILLEGAL_FILENAME_CHARS, '')
    .replace(/\s+/g, ' ')
    .trim();

  const lowerExt = ext.toLowerCase();
  const baseWithoutSameExt = cleanedInput.toLowerCase().endsWith(lowerExt)
    ? cleanedInput.slice(0, -ext.length).trim()
    : cleanedInput;

  const cleanedFallback =
    fallbackBase
      .replace(ILLEGAL_FILENAME_CHARS, '')
      .replace(/\s+/g, ' ')
      .trim() || 'documento';

  const base = baseWithoutSameExt.replace(/\.+$/, '').trim() || cleanedFallback;
  return `${base}${ext}`;
}

/**
 * Triggers a client-side file download for a Blob and revokes the temporary ObjectURL cleanly.
 */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';

  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);

  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1500);
}

/**
 * Generates a collision-resistant client ID, safe even over non-HTTPS LAN origins
 * where `crypto.randomUUID` is unavailable on mobile browsers.
 */
export function createId(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID();
  }

  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.getRandomValues === 'function'
  ) {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 11)}`;
}
