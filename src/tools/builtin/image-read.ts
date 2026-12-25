import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import type { ImageContentBlock } from "../../core/types.js";

/** Maximum raw byte size for inline image reads (10 MiB). */
export const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;

export type SupportedInlineImageMediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

const IMAGE_EXTENSION_TO_MEDIA_TYPE: Record<string, SupportedInlineImageMediaType> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

/**
 * Detects supported raster image MIME types from leading magic bytes.
 * Returns `null` when the bytes do not match PNG, JPEG, GIF, or WebP.
 */
export function detectImageMediaTypeFromBytes(
  buf: Uint8Array,
): SupportedInlineImageMediaType | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }

  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }

  if (
    buf.length >= 6 &&
    buf[0] === 0x47 && // G
    buf[1] === 0x49 && // I
    buf[2] === 0x46 && // F
    buf[3] === 0x38 && // 8
    (buf[4] === 0x37 || buf[4] === 0x39) && // 7 or 9
    buf[5] === 0x61 // a
  ) {
    return "image/gif";
  }

  if (
    buf.length >= 12 &&
    buf[0] === 0x52 && // R
    buf[1] === 0x49 && // I
    buf[2] === 0x46 && // F
    buf[3] === 0x46 && // F
    buf[8] === 0x57 && // W
    buf[9] === 0x45 && // E
    buf[10] === 0x42 && // B
    buf[11] === 0x50 // P
  ) {
    return "image/webp";
  }

  return null;
}

export function detectImageMediaTypeFromExtension(
  filePath: string,
): SupportedInlineImageMediaType | null {
  const ext = extname(filePath).toLowerCase();
  return IMAGE_EXTENSION_TO_MEDIA_TYPE[ext] ?? null;
}

export interface ImageDimensions {
  width: number;
  height: number;
}

/**
 * Best-effort parser for image width/height from PNG, GIF, JPEG, or WebP headers.
 */
export function parseImageDimensions(
  buf: Buffer,
  mediaType: SupportedInlineImageMediaType,
): ImageDimensions | null {
  if (mediaType === "image/png" && buf.length >= 24) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  if (mediaType === "image/gif" && buf.length >= 10) {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  if (mediaType === "image/webp" && buf.length >= 30) {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8 " && buf.length >= 30) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === "VP8L" && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === "VP8X" && buf.length >= 30) {
      const b24 = buf[24] ?? 0;
      const b25 = buf[25] ?? 0;
      const b26 = buf[26] ?? 0;
      const b27 = buf[27] ?? 0;
      const b28 = buf[28] ?? 0;
      const b29 = buf[29] ?? 0;
      const width = 1 + (b24 | (b25 << 8) | (b26 << 16));
      const height = 1 + (b27 | (b28 << 8) | (b29 << 16));
      return width > 0 && height > 0 ? { width, height } : null;
    }
    return null;
  }

  if (mediaType === "image/jpeg" && buf.length >= 4) {
    let offset = 2;
    while (offset + 4 <= buf.length) {
      if (buf[offset] !== 0xff) break;
      while (offset < buf.length && buf[offset] === 0xff) offset++;
      if (offset >= buf.length) break;
      const marker = buf[offset];
      if (marker === undefined) break;
      offset++;
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01) continue;
      if (marker >= 0xd0 && marker <= 0xd7) continue;
      if (offset + 2 > buf.length) break;
      const segmentLength = buf.readUInt16BE(offset);
      if (segmentLength < 2 || offset + segmentLength > buf.length) break;
      // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && offset + 7 <= buf.length) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      offset += segmentLength;
    }
  }

  return null;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function readLeadingBytes(filePath: string, length = 16): Buffer {
  const fd = openSync(filePath, "r");
  try {
    const header = Buffer.alloc(length);
    const bytesRead = readSync(fd, header, 0, length, 0);
    return header.subarray(0, bytesRead);
  } finally {
    closeSync(fd);
  }
}

export type InlineImageReadOutcome =
  | { kind: "not_image" }
  | { kind: "error"; message: string }
  | { kind: "image"; summary: string; image: ImageContentBlock };

/**
 * Inspects a local file and, if it is a supported raster image (by extension or magic bytes),
 * reads it into an inline `ImageContentBlock` suitable for multimodal LLM tool results.
 *
 * Uses magic bytes when present so temporary/extensionless or misnamed image files
 * (e.g. a PNG saved with a `.jpg` or temp filename) still declare the exact MIME type
 * required by strict provider APIs.
 */
export function tryReadInlineImage(
  filePath: string,
  displayPath: string,
  maxBytes = MAX_INLINE_IMAGE_BYTES,
): InlineImageReadOutcome {
  const extMediaType = detectImageMediaTypeFromExtension(filePath);
  const stats = statSync(filePath);
  if (!stats.isFile()) {
    return { kind: "not_image" };
  }

  if (stats.size === 0) {
    if (extMediaType) {
      return {
        kind: "error",
        message: `Image file "${displayPath}" is empty (0 bytes) and cannot be inspected.`,
      };
    }
    return { kind: "not_image" };
  }

  const header = readLeadingBytes(filePath, 16);
  const magicMediaType = detectImageMediaTypeFromBytes(header);
  const mediaType = magicMediaType ?? extMediaType;
  if (!mediaType) {
    return { kind: "not_image" };
  }

  if (!magicMediaType && extMediaType) {
    return {
      kind: "error",
      message:
        `File "${displayPath}" has image extension "${extname(filePath)}" but its contents ` +
        `do not match a valid PNG, JPEG, GIF, or WebP image.`,
    };
  }

  if (stats.size > maxBytes) {
    return {
      kind: "error",
      message:
        `Image file "${displayPath}" is too large to inline (${formatByteSize(stats.size)}, ` +
        `limit ${formatByteSize(maxBytes)}). Resize or compress the image before reading it.`,
    };
  }

  const buffer = readFileSync(filePath);
  const dims = parseImageDimensions(buffer, mediaType);
  const dimText = dims ? `, ${dims.width}x${dims.height}` : "";
  const summary =
    `Image: ${displayPath} (${mediaType}, ${formatByteSize(buffer.length)}${dimText}) ` +
    `— attached inline for visual inspection.`;

  return {
    kind: "image",
    summary,
    image: {
      type: "image",
      mediaType,
      data: buffer.toString("base64"),
      filename: basename(filePath),
    },
  };
}
