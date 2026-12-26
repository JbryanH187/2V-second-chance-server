// The photos the home page leads with, hand-picked. A base name is a picture without its size
// suffix.
export const FEATURED_BASES = [
  "leica-q2-1",
  "atari-2600-1",
  "clothing-jacket-1",
  "jbl-flip-4-1",
  "apple-airpods-max-1",
] as const;

export const FEATURED_LIMIT = 5;

/** The image_path a seeded or local item stores for a base name (the 800 px file). */
export function featuredImagePath(base: string): string {
  return `items/${base}-800.webp`;
}
