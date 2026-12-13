import type { RotationDegrees } from '../types/app';

export type ExifOrientation = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

export interface ExifOrientationInfo {
  orientation: ExifOrientation;
  rotationDegrees: RotationDegrees;
  flipHorizontal: boolean;
  swapsDimensions: boolean;
  needsCorrection: boolean;
}

const DEFAULT_EXIF_INFO: ExifOrientationInfo = {
  orientation: 1,
  rotationDegrees: 0,
  flipHorizontal: false,
  swapsDimensions: false,
  needsCorrection: false,
};

/**
 * Maximum header bytes to inspect when scanning a JPEG Blob for APP1/EXIF.
 * 512 KB covers standard phone photos even with large ICC profiles or embedded thumbnails.
 */
const MAX_EXIF_HEADER_SCAN_BYTES = 512 * 1024;

/**
 * Maps an EXIF Orientation tag (1..8) to the clockwise rotation and horizontal flip
 * required to bring raw sensor pixels into upright viewing orientation.
 *
 * Standard EXIF definitions:
 * - 1: Normal (0° CW)
 * - 2: Flip horizontal (0° CW + mirror X)
 * - 3: Rotate 180° CW
 * - 4: Flip vertical (180° CW + mirror X)
 * - 5: Transpose (90° CW + mirror X)
 * - 6: Rotate 90° CW
 * - 7: Transverse (270° CW + mirror X)
 * - 8: Rotate 270° CW
 */
export function orientationToExifInfo(value: number): ExifOrientationInfo {
  switch (value) {
    case 2:
      return {
        orientation: 2,
        rotationDegrees: 0,
        flipHorizontal: true,
        swapsDimensions: false,
        needsCorrection: true,
      };
    case 3:
      return {
        orientation: 3,
        rotationDegrees: 180,
        flipHorizontal: false,
        swapsDimensions: false,
        needsCorrection: true,
      };
    case 4:
      return {
        orientation: 4,
        rotationDegrees: 180,
        flipHorizontal: true,
        swapsDimensions: false,
        needsCorrection: true,
      };
    case 5:
      return {
        orientation: 5,
        rotationDegrees: 90,
        flipHorizontal: true,
        swapsDimensions: true,
        needsCorrection: true,
      };
    case 6:
      return {
        orientation: 6,
        rotationDegrees: 90,
        flipHorizontal: false,
        swapsDimensions: true,
        needsCorrection: true,
      };
    case 7:
      return {
        orientation: 7,
        rotationDegrees: 270,
        flipHorizontal: true,
        swapsDimensions: true,
        needsCorrection: true,
      };
    case 8:
      return {
        orientation: 8,
        rotationDegrees: 270,
        flipHorizontal: false,
        swapsDimensions: true,
        needsCorrection: true,
      };
    case 1:
    default:
      return DEFAULT_EXIF_INFO;
  }
}

function isStandaloneJpegMarker(marker: number): boolean {
  // TEM (0x01) and RST0..RST7 (0xD0..0xD7) and SOI (0xD8) carry no length payload
  return marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8);
}

/**
 * Parses JPEG EXIF APP1 Orientation tag (1..8) directly from raw bytes,
 * supporting both Intel little-endian (`II`) and Motorola big-endian (`MM`) TIFF headers.
 * Non-JPEG files or malformed headers gracefully resolve to orientation 1.
 */
export function parseExifOrientationFromBuffer(
  input: ArrayBuffer | Uint8Array,
): ExifOrientationInfo {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 12) {
    return DEFAULT_EXIF_INFO;
  }

  // Must start with JPEG SOI marker: 0xFF 0xD8
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return DEFAULT_EXIF_INFO;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const length = bytes.byteLength;
  let offset = 2;

  while (offset + 1 < length) {
    // Advance until 0xFF marker prefix
    if (bytes[offset] !== 0xff) {
      return DEFAULT_EXIF_INFO;
    }

    // Skip optional 0xFF padding bytes per JPEG spec
    while (offset < length && bytes[offset] === 0xff) {
      offset += 1;
    }

    if (offset >= length) {
      return DEFAULT_EXIF_INFO;
    }

    const marker = bytes[offset];
    offset += 1;

    // SOS (0xDA) or EOI (0xD9): metadata headers have ended
    if (marker === 0xda || marker === 0xd9) {
      return DEFAULT_EXIF_INFO;
    }

    if (isStandaloneJpegMarker(marker)) {
      continue;
    }

    // Need at least 2 bytes for segment length
    if (offset + 2 > length) {
      return DEFAULT_EXIF_INFO;
    }

    const segmentLength = view.getUint16(offset, false);
    if (segmentLength < 2) {
      return DEFAULT_EXIF_INFO;
    }

    const segmentEnd = Math.min(length, offset + segmentLength);

    // APP1 marker (0xE1) may contain Exif\0\0 payload (or XMP; verify header)
    if (marker === 0xe1 && offset + 16 <= segmentEnd) {
      const hasExifHeader =
        bytes[offset + 2] === 0x45 && // 'E'
        bytes[offset + 3] === 0x78 && // 'x'
        bytes[offset + 4] === 0x69 && // 'i'
        bytes[offset + 5] === 0x66 && // 'f'
        bytes[offset + 6] === 0x00 &&
        bytes[offset + 7] === 0x00;

      if (hasExifHeader) {
        const tiffStart = offset + 8;
        if (tiffStart + 8 <= segmentEnd) {
          const byteOrder = view.getUint16(tiffStart, false);
          let littleEndian: boolean | null = null;
          if (byteOrder === 0x4949) {
            littleEndian = true; // 'II' Intel little-endian
          } else if (byteOrder === 0x4d4d) {
            littleEndian = false; // 'MM' Motorola big-endian
          }

          if (littleEndian !== null) {
            const tiffMagic = view.getUint16(tiffStart + 2, littleEndian);
            if (tiffMagic === 0x002a) {
              const firstIfdOffset = view.getUint32(tiffStart + 4, littleEndian);
              const ifdStart = tiffStart + firstIfdOffset;

              if (ifdStart >= tiffStart && ifdStart + 2 <= segmentEnd) {
                const entryCount = view.getUint16(ifdStart, littleEndian);
                for (let i = 0; i < entryCount; i += 1) {
                  const entryOffset = ifdStart + 2 + i * 12;
                  if (entryOffset + 12 > segmentEnd) {
                    break;
                  }

                  const tag = view.getUint16(entryOffset, littleEndian);
                  if (tag === 0x0112) {
                    const fieldType = view.getUint16(entryOffset + 2, littleEndian);
                    const value =
                      fieldType === 4
                        ? view.getUint32(entryOffset + 8, littleEndian)
                        : view.getUint16(entryOffset + 8, littleEndian);

                    if (value >= 1 && value <= 8) {
                      return orientationToExifInfo(value);
                    }
                    return DEFAULT_EXIF_INFO;
                  }
                }
              }
            }
          }
        }
      }
    }

    offset = segmentEnd;
  }

  return DEFAULT_EXIF_INFO;
}

/**
 * Reads only the leading header slice of a Blob/File to parse JPEG EXIF orientation quickly.
 */
export async function parseExifOrientation(blob: Blob): Promise<ExifOrientationInfo> {
  try {
    const sliceEnd = Math.min(blob.size, MAX_EXIF_HEADER_SCAN_BYTES);
    const buffer = await blob.slice(0, sliceEnd).arrayBuffer();
    return parseExifOrientationFromBuffer(buffer);
  } catch {
    return DEFAULT_EXIF_INFO;
  }
}

/**
 * Returns true upright pixel dimensions given raw sensor dimensions and parsed EXIF orientation.
 */
export function getUprightDimensions(
  rawWidth: number,
  rawHeight: number,
  exifInfo: ExifOrientationInfo,
): { width: number; height: number } {
  return exifInfo.swapsDimensions
    ? { width: rawHeight, height: rawWidth }
    : { width: rawWidth, height: rawHeight };
}

/**
 * Returns effective visual dimensions after applying a user clockwise rotation to upright dimensions.
 */
export function getEffectiveDimensions(
  uprightWidth: number,
  uprightHeight: number,
  userRotation: RotationDegrees,
): { width: number; height: number } {
  return userRotation === 90 || userRotation === 270
    ? { width: uprightHeight, height: uprightWidth }
    : { width: uprightWidth, height: uprightHeight };
}

/**
 * Combines two clockwise 90-degree rotations cleanly into 0 | 90 | 180 | 270.
 */
export function combineClockwiseRotations(
  a: RotationDegrees,
  b: RotationDegrees,
): RotationDegrees {
  const normalized = (((a + b) % 360) + 360) % 360;
  if (normalized === 90 || normalized === 180 || normalized === 270) {
    return normalized;
  }
  return 0;
}
