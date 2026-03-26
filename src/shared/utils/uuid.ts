/**
 * Generate a random UUID v4 string.
 *
 * Uses crypto.randomUUID() when available (secure context: HTTPS or localhost).
 * Falls back to a manual v4 UUID implementation for non-secure HTTP contexts.
 */
export function generateUUID(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // Fallback: manual v4 UUID (same format, random hex segments)
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}
