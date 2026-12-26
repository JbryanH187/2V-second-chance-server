export const EXCERPT_MAX = 140;

// The listing generators open with a sentence that only states color or material
// ("Color negro, 128 GB.", "Lino, color azul, talla M, corte hombre."): it tells nothing a card
// does not already show, so the excerpt skips it.
const SPEC_SENTENCE = /^(color|material)\b|^[^,.]{1,60},\s*color\b/i;

/**
 * The first sentence of a description that tells something, at most 140 characters (a longer
 * one is cut on a word boundary and ends in "…"). Null when there is no such sentence.
 */
export function excerpt(description: string): string | null {
  const sentences = description
    .replace(/\s+/g, " ")
    .trim()
    // A sentence ends at . ! ? … followed by a space: "3.5 mm" stays whole.
    .split(/(?<=[.!?…])\s+/);
  const first = sentences.find((s) => s !== "" && !SPEC_SENTENCE.test(s));
  if (first === undefined) return null;
  if (first.length <= EXCERPT_MAX) return first;

  let cut = first.slice(0, EXCERPT_MAX - 1);
  const space = cut.lastIndexOf(" ");
  if (space > 0) cut = cut.slice(0, space);
  // Never end on half of a surrogate pair.
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut.trimEnd().replace(/[,;:\s]+$/, "")}…`;
}
