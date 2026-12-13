/** With `frameParts=1`, T3 splits frames over 48 KiB; every part but the last starts with U+001E. */
export const PART_PREFIX = "\u001e";
export const PART_SIZE = 48 * 1024;

/**
 * Feeds one received frame. Returns the whole message once its last part arrives, else `null`
 * and keeps the part in `parts`.
 */
export function joinFrame(parts: string[], frame: string): string | null {
  if (frame.startsWith(PART_PREFIX)) {
    parts.push(frame.slice(1));
    return null;
  }
  if (parts.length === 0) return frame;
  parts.push(frame);
  const whole = parts.join("");
  parts.length = 0;
  return whole;
}

/** Splits a message the way T3 does, for a client that asked for frame parts. */
export function splitFrame(text: string, size = PART_SIZE): string[] {
  if (text.length <= size) return [text];
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    const piece = text.slice(i, i + size);
    out.push(i + size < text.length ? PART_PREFIX + piece : piece);
  }
  return out;
}
