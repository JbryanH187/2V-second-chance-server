import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Router, type Request, type RequestHandler, type Response } from "express";
import { requireAuth } from "./auth/middleware.ts";
import { sendResult } from "./http/errors.ts";

// Photos uploaded by sellers: the raw body of the request, at most 4 MB, kept under
// <assets>/uploads with a random name. The type comes from the structure of the file, never
// from the Content-Type header, and the web resizes before uploading (no image library here).

export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;

const IMAGE_TYPES = {
  jpg: { mime: "image/jpeg" },
  png: { mime: "image/png" },
  webp: { mime: "image/webp" },
} as const;
export type UploadExtension = keyof typeof IMAGE_TYPES;

/** Some encoders pad the end with zeros; anything else after an image is not part of it. */
const onlyPadding = (b: Buffer, from: number) => b.subarray(from).every((byte) => byte === 0);

/** Markers up to the scan, a frame with a size, and EOI as the last thing in the file. */
function isJpeg(b: Buffer): boolean {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return false;
  let sized = false;
  for (let at = 2; at + 4 <= b.length; ) {
    if (b[at] !== 0xff) return false;
    const marker = b[at + 1]!;
    if (marker === 0xff) {
      at++; // fill byte
      continue;
    }
    const length = b.readUInt16BE(at + 2);
    if (length < 2 || at + 2 + length > b.length) return false;
    // SOF0..SOF15 carry the size; C4, C8 and CC are other things.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 8) return false;
      sized = b.readUInt16BE(at + 5) > 0 && b.readUInt16BE(at + 7) > 0;
    }
    at += 2 + length;
    if (marker === 0xda) {
      const end = b.lastIndexOf(Buffer.from([0xff, 0xd9]));
      return sized && end >= at && onlyPadding(b, end + 2);
    }
  }
  return false;
}

/** IHDR with a size first, pixel data somewhere, and IEND as the last chunk. */
function isPng(b: Buffer): boolean {
  if (!b.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  let data = false;
  for (let at = 8; at + 12 <= b.length; ) {
    const length = b.readUInt32BE(at);
    const type = b.toString("latin1", at + 4, at + 8);
    const next = at + 12 + length;
    if (next > b.length) return false;
    if (at === 8 && (type !== "IHDR" || length !== 13 || !b.readUInt32BE(at + 8) || !b.readUInt32BE(at + 12))) return false;
    if (type === "IDAT" && length > 0) data = true;
    if (type === "IEND") return data && onlyPadding(b, next);
    at = next;
  }
  return false;
}

/** RIFF as long as it says, whole chunks, and at least one with pixels. */
function isWebp(b: Buffer): boolean {
  if (b.length < 20 || b.toString("latin1", 0, 4) !== "RIFF" || b.toString("latin1", 8, 12) !== "WEBP") return false;
  const end = 8 + b.readUInt32LE(4);
  if (end > b.length || !onlyPadding(b, end)) return false;
  let pixels = false;
  let at = 12;
  while (at + 8 <= end) {
    const type = b.toString("latin1", at, at + 4);
    const length = b.readUInt32LE(at + 4);
    if (at + 8 + length > end) return false;
    if (at === 12 && !["VP8 ", "VP8L", "VP8X"].includes(type)) return false;
    if (type === "VP8 " && length >= 10 && b.readUIntBE(at + 11, 3) === 0x9d012a) pixels = true;
    if (type === "VP8L" && length >= 5 && b[at + 8] === 0x2f) pixels = true;
    if (type === "ANMF" && length > 16) pixels = true;
    at += 8 + length + (length % 2);
  }
  return pixels && at >= end;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Extension for a file that is a whole JPEG, PNG or WebP, or null. It checks the structure, not the
 * pixels (no image library here): a signature alone, a truncated file or one with something else
 * appended is not an image.
 */
export function sniffImage(bytes: Buffer): UploadExtension | null {
  if (isJpeg(bytes)) return "jpg";
  if (isPng(bytes)) return "png";
  return isWebp(bytes) ? "webp" : null;
}

/** Content type of a stored upload by its extension (what /media sends). */
export const uploadMime = (ext: string): string | undefined => IMAGE_TYPES[ext as UploadExtension]?.mime;

/** The only shape of a stored upload's name: a random UUID and a served extension. */
export const UPLOAD_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/;
/** Does an `imagePath` point into uploads/ (either slash, any case)? Then it must match UPLOAD_PATH. */
export const POINTS_INTO_UPLOADS = /^uploads[\\/]/i;
/** The only shape of an `imagePath` that points at an upload. */
export const UPLOAD_PATH = /^uploads\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpg|png|webp))$/;

export const uploadsDir = (assetsDir: string) => path.resolve(assetsDir, "uploads");

/** Does the file an `uploads/<uuid>.<ext>` path names exist? */
export async function uploadExists(assetsDir: string, imagePath: string): Promise<boolean> {
  const match = UPLOAD_PATH.exec(imagePath);
  if (!match) return false;
  try {
    return (await fs.promises.stat(path.join(uploadsDir(assetsDir), match[1]!))).isFile();
  } catch {
    return false;
  }
}

class TooLarge extends Error {}

/** An oversized body is still read (and thrown away) up to this much, so the client can read the 413. */
const DRAIN_LIMIT_BYTES = 32 * 1024 * 1024;

/**
 * Reads the body. Past `limit` it stops keeping bytes (nothing over the limit is ever
 * buffered) and the request fails with TooLarge once the client is done sending, or at once when
 * a client keeps sending far beyond any sensible size. Answering while the client is still
 * writing would close the socket under it and reset the connection before it saw the 413.
 */
function readLimited(req: Request, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= limit) {
        chunks.push(chunk);
        return;
      }
      chunks.length = 0;
      if (size > DRAIN_LIMIT_BYTES) {
        req.removeAllListeners("data");
        req.resume();
        reject(new TooLarge());
      }
    });
    req.on("end", () => (size > limit ? reject(new TooLarge()) : resolve(Buffer.concat(chunks))));
    req.on("error", reject);
  });
}

/** POST /api/uploads. Mounted before express.json: the body is an image, whatever its header says. */
export function createUploadsRouter(assetsDir: string, limit: RequestHandler): Router {
  const router = Router();
  router.post("/uploads", requireAuth, limit, async (req: Request, res: Response, next) => {
    try {
      let bytes: Buffer;
      try {
        bytes = await readLimited(req, MAX_UPLOAD_BYTES);
      } catch (err) {
        // The rest of the body is drained and thrown away (readLimited), never buffered; closing
        // the socket here would reset a client that is still writing before it could read the 413.
        if (err instanceof TooLarge) return sendResult(res, { status: 413, body: { error: "payload_too_large" } });
        throw err;
      }
      const ext = sniffImage(bytes);
      if (!ext) return sendResult(res, { status: 415, body: { error: "unsupported_media_type" } });

      const dir = uploadsDir(assetsDir);
      await fs.promises.mkdir(dir, { recursive: true });
      const name = `${randomUUID()}.${ext}`;
      // Written next to its final name and renamed: a reader never sees half a file.
      const temporary = path.join(dir, `.${name}.tmp`);
      try {
        await fs.promises.writeFile(temporary, bytes, { flag: "wx" });
        await fs.promises.rename(temporary, path.join(dir, name));
      } catch (err) {
        await fs.promises.rm(temporary, { force: true }).catch(() => undefined);
        throw err;
      }
      sendResult(res, { status: 201, body: { imagePath: `uploads/${name}` } });
    } catch (err) {
      next(err);
    }
  });
  return router;
}
