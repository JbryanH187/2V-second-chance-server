// The smallest files that really are images: uploads are judged by structure, not by their first bytes.

const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
// The CRC is not checked by the API (it has no image library), so it stays 0 here.
const chunk = (type: string, data: Buffer) => Buffer.concat([u32(data.length), Buffer.from(type, "latin1"), data, u32(0)]);

/** A 1x1 PNG; `size` pads it with one ancillary chunk to an exact length. */
export function png(size?: number): Buffer {
  const head = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
  ];
  const tail = [chunk("IDAT", Buffer.from([0x78, 0x9c, 0x63, 0, 0, 0, 4, 0, 1])), chunk("IEND", Buffer.alloc(0))];
  const base = Buffer.concat([...head, ...tail]).length;
  return Buffer.concat([...head, ...(size ? [chunk("tEXt", Buffer.alloc(size - base - 12, 7))] : []), ...tail]);
}

/** SOI, JFIF, a 1x1 frame, one scan and EOI. */
export const jpeg = (): Buffer =>
  Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    Buffer.from([0xff, 0xe0, 0, 16]), Buffer.from("JFIF\0", "latin1"), Buffer.from([1, 1, 0, 0, 1, 0, 1, 0, 0]),
    Buffer.from([0xff, 0xc0, 0, 11, 8, 0, 1, 0, 1, 1, 1, 0x11, 0]),
    Buffer.from([0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0]),
    Buffer.from([0x37, 0xff, 0x00, 0x12]),
    Buffer.from([0xff, 0xd9]),
  ]);

/** A 1x1 lossy WebP. */
export const webp = (): Buffer => Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64");
