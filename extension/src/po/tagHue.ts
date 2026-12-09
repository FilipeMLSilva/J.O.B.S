// The stable colour of a label or component chip. ONE pure function so the panel, the webview and the design kit agree: the same name
// is the same hue everywhere, in both themes (the 8 muted tag hues per theme are in design/2.3/KIT.md). A leaf module: no `vscode`, no imports.

export const TAG_HUES = 8;

/**
 * The index (0..7) of a name's tag hue: the name trimmed and lower-cased, its UTF-8 bytes through 32-bit FNV-1a (offset 0x811c9dc5, prime 0x01000193),
 * modulo 8. `Math.imul` keeps the multiplication in 32 bits and `>>> 0` keeps the hash unsigned.
 */
export function tagHueIndex(name: string): number {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(name.trim().toLowerCase())) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % TAG_HUES;
}
