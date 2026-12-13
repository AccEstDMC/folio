import type { CompressionLevel, ImageItem, RotationDegrees, ScannerFilter } from '../types/app';
import { createId, stripExtension } from './format';
import { parseExifOrientation, parseExifOrientationFromBuffer } from './exif';

export type DetectedImageFormat = 'jpeg' | 'png' | 'webp' | 'heic' | 'other';

export interface ProcessedImageAsset {
  kind: 'raw-jpg' | 'raw-png' | 'processed-jpg' | 'processed-png';
  bytes: Uint8Array;
  rawWidth: number;
  rawHeight: number;
  /**
   * Clockwise EXIF rotation still needed when drawing raw bytes into PDF.
   * Always `0` for Canvas-processed assets (already decoded upright via `from-image`).
   */
  exifRotationDegrees: RotationDegrees;
}

export interface IngestImageOptions {
  onStatus?: (message: string) => void;
}

interface DecodedImageSource {
  source: CanvasImageSource;
  width: number;
  height: number;
  release: () => void;
}

const PREVIEW_MAX_EDGE = 1440;
const BALANCED_MAX_EDGE = 2800;
const LIGHT_MAX_EDGE = 1850;

const LOSSLESS_JPEG_QUALITY = 0.98;
const BALANCED_JPEG_QUALITY = 0.88;
const LIGHT_JPEG_QUALITY = 0.72;
const PREVIEW_JPEG_QUALITY = 0.93;
const HEIC_CONVERSION_QUALITY = 0.96;

/**
 * Safety cap only triggered for extreme ultra-high-megapixel images when Canvas processing
 * is required (raw lossless embedding bypasses Canvas completely and preserves any size).
 */
const CANVAS_FALLBACK_MAX_EDGE = 8192;
const CANVAS_FALLBACK_STEPS = [6144, 4096] as const;

const HEIC_BRANDS = new Set([
  'heic',
  'heix',
  'hevc',
  'hevx',
  'heim',
  'heis',
  'hevm',
  'hevs',
  'mif1',
  'msf1',
]);

// Precomputed 1025-entry tone LUTs for fast O(N) scanner filtering without inner-loop Math.pow
const CRISP_COLOR_LUT = (() => {
  const lut = new Uint8Array(1025);
  const whitePoint = 0.9;
  for (let i = 0; i <= 1024; i += 1) {
    const n = i / 1024;
    if (n >= whitePoint) {
      lut[i] = 255;
    } else {
      const t = n / whitePoint;
      lut[i] = Math.round(Math.pow(t, 1.26) * 255);
    }
  }
  return lut;
})();

const SCANNER_BW_LUT = (() => {
  const lut = new Uint8Array(1025);
  const blackPoint = 0.26;
  const whitePoint = 0.87;
  const span = whitePoint - blackPoint;
  for (let i = 0; i <= 1024; i += 1) {
    const n = i / 1024;
    if (n >= whitePoint) {
      lut[i] = 255;
    } else if (n <= blackPoint) {
      lut[i] = 0;
    } else {
      const t = (n - blackPoint) / span;
      lut[i] = Math.round(Math.pow(t, 1.8) * 255);
    }
  }
  return lut;
})();

/**
 * Inspects file magic bytes to identify the true encoded container format
 * rather than trusting file extensions or browser-inferred MIME strings alone.
 */
export function detectImageFormatFromBytes(bytes: Uint8Array): DetectedImageFormat {
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'jpeg';
  }

  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'png';
  }

  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x45 && // E
    bytes[10] === 0x42 && // B
    bytes[11] === 0x50 // P
  ) {
    return 'webp';
  }

  // ISO BMFF box header: [size:4]['ftyp':4][majorBrand:4]
  if (
    bytes.byteLength >= 12 &&
    bytes[4] === 0x66 && // f
    bytes[5] === 0x74 && // t
    bytes[6] === 0x79 && // y
    bytes[7] === 0x70 // p
  ) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]).toLowerCase();
    if (HEIC_BRANDS.has(brand)) {
      return 'heic';
    }
  }

  return 'other';
}

export async function isHeicFile(file: File): Promise<boolean> {
  const lowerName = file.name.toLowerCase();
  const lowerMime = file.type.toLowerCase();

  if (
    lowerName.endsWith('.heic') ||
    lowerName.endsWith('.heif') ||
    lowerMime === 'image/heic' ||
    lowerMime === 'image/heif' ||
    lowerMime === 'image/heic-sequence' ||
    lowerMime === 'image/heif-sequence'
  ) {
    return true;
  }

  try {
    const header = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    return detectImageFormatFromBytes(header) === 'heic';
  } catch {
    return false;
  }
}

/**
 * Lazily loads `heic2any` only when a HEIC/HEIF file is encountered,
 * converting it cleanly to a high-quality upright JPEG File.
 */
async function convertHeicToJpegFile(file: File): Promise<File> {
  const { default: heic2any } = await import('heic2any');
  const converted = await heic2any({
    blob: file,
    toType: 'image/jpeg',
    quality: HEIC_CONVERSION_QUALITY,
  });

  const resultBlob = Array.isArray(converted) ? converted[0] : converted;
  if (!resultBlob) {
    throw new Error('La conversión HEIC no devolvió una imagen válida.');
  }

  const baseName = stripExtension(file.name) || 'foto';
  return new File([resultBlob], `${baseName}.jpg`, {
    type: 'image/jpeg',
    lastModified: file.lastModified || Date.now(),
  });
}

/**
 * Decodes an image Blob/File with EXIF orientation automatically applied (`from-image`)
 * so Canvas drawing produces true upright pixels and never double-rotates EXIF.
 */
async function decodeImageSource(blob: Blob): Promise<DecodedImageSource> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        release: () => bitmap.close(),
      };
    } catch {
      try {
        const bitmap = await createImageBitmap(blob);
        return {
          source: bitmap,
          width: bitmap.width,
          height: bitmap.height,
          release: () => bitmap.close(),
        };
      } catch {
        // Fall through to HTMLImageElement decoder
      }
    }
  }

  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.decoding = 'async';
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('No se pudo decodificar la imagen.'));
      el.src = objectUrl;
    });

    if (typeof img.decode === 'function') {
      await img.decode().catch(() => undefined);
    }

    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      release: () => URL.revokeObjectURL(objectUrl),
    };
  } catch (error) {
    URL.revokeObjectURL(objectUrl);
    throw error;
  }
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: 'image/jpeg' | 'image/png',
  quality?: number,
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) {
          resolve(blob);
        } else {
          reject(new Error('No se pudo codificar la imagen desde el lienzo.'));
        }
      },
      mimeType,
      quality,
    );
  });
}

/**
 * Estimates a smooth coarse illumination / paper-white grid for document scanning.
 * Samples high percentiles per cell (ignoring dark ink lines), clamps against a global
 * paper-white floor so dark desk borders don't get blown into noise, and blurs smoothly.
 */
function estimateBackgroundGrid(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  channels: 1 | 3,
): { cols: number; rows: number; grid: Float32Array } {
  const cols = Math.max(8, Math.min(48, Math.round(width / 48)));
  const rows = Math.max(8, Math.min(48, Math.round(height / 48)));
  const cellCount = cols * rows;
  const grid = new Float32Array(cellCount * channels);

  const cellW = width / cols;
  const cellH = height / rows;
  const samplesPerAxis = 8;
  const maxSamples = samplesPerAxis * samplesPerAxis;

  const sampleBuf0 = new Float32Array(maxSamples);
  const sampleBuf1 = channels === 3 ? new Float32Array(maxSamples) : null;
  const sampleBuf2 = channels === 3 ? new Float32Array(maxSamples) : null;

  for (let gy = 0; gy < rows; gy += 1) {
    const y0 = Math.floor(gy * cellH);
    const y1 = Math.max(y0 + 1, Math.min(height, Math.floor((gy + 1) * cellH)));
    const spanY = y1 - y0;

    for (let gx = 0; gx < cols; gx += 1) {
      const x0 = Math.floor(gx * cellW);
      const x1 = Math.max(x0 + 1, Math.min(width, Math.floor((gx + 1) * cellW)));
      const spanX = x1 - x0;

      let count = 0;
      for (let sy = 0; sy < samplesPerAxis; sy += 1) {
        const py = Math.min(height - 1, y0 + Math.floor(((sy + 0.5) / samplesPerAxis) * spanY));
        const rowOffset = py * width;
        for (let sx = 0; sx < samplesPerAxis; sx += 1) {
          const px = Math.min(width - 1, x0 + Math.floor(((sx + 0.5) / samplesPerAxis) * spanX));
          const p = (rowOffset + px) * 4;
          if (channels === 1) {
            sampleBuf0[count] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
          } else {
            sampleBuf0[count] = data[p];
            sampleBuf1![count] = data[p + 1];
            sampleBuf2![count] = data[p + 2];
          }
          count += 1;
        }
      }

      const pctIndex = Math.min(count - 1, Math.floor(count * 0.88));
      const base = (gy * cols + gx) * channels;

      const s0 = sampleBuf0.subarray(0, count);
      s0.sort();
      grid[base] = s0[pctIndex];

      if (channels === 3) {
        const s1 = sampleBuf1!.subarray(0, count);
        const s2 = sampleBuf2!.subarray(0, count);
        s1.sort();
        s2.sort();
        grid[base + 1] = s1[pctIndex];
        grid[base + 2] = s2[pctIndex];
      }
    }
  }

  // Compute global paper white per channel (85th percentile across cells) to protect dark borders
  for (let c = 0; c < channels; c += 1) {
    const channelVals = new Float32Array(cellCount);
    for (let i = 0; i < cellCount; i += 1) {
      channelVals[i] = grid[i * channels + c];
    }
    channelVals.sort();
    const globalPaper = channelVals[Math.min(cellCount - 1, Math.floor(cellCount * 0.85))];
    const floorVal = Math.max(85, globalPaper * 0.56);

    for (let i = 0; i < cellCount; i += 1) {
      const idx = i * channels + c;
      if (grid[idx] < floorVal) {
        grid[idx] = floorVal;
      }
    }
  }

  // 2-pass separable 3-tap box blur over the coarse grid for seamless illumination transitions
  const temp = new Float32Array(grid.length);
  for (let pass = 0; pass < 2; pass += 1) {
    // Horizontal blur
    for (let gy = 0; gy < rows; gy += 1) {
      const rowBase = gy * cols;
      for (let gx = 0; gx < cols; gx += 1) {
        const xPrev = gx > 0 ? gx - 1 : 0;
        const xNext = gx + 1 < cols ? gx + 1 : cols - 1;
        const dst = (rowBase + gx) * channels;
        const i0 = (rowBase + xPrev) * channels;
        const i1 = (rowBase + gx) * channels;
        const i2 = (rowBase + xNext) * channels;
        for (let c = 0; c < channels; c += 1) {
          temp[dst + c] = (grid[i0 + c] + grid[i1 + c] * 2 + grid[i2 + c]) * 0.25;
        }
      }
    }
    // Vertical blur
    for (let gy = 0; gy < rows; gy += 1) {
      const yPrev = gy > 0 ? gy - 1 : 0;
      const yNext = gy + 1 < rows ? gy + 1 : rows - 1;
      for (let gx = 0; gx < cols; gx += 1) {
        const dst = (gy * cols + gx) * channels;
        const i0 = (yPrev * cols + gx) * channels;
        const i1 = (gy * cols + gx) * channels;
        const i2 = (yNext * cols + gx) * channels;
        for (let c = 0; c < channels; c += 1) {
          grid[dst + c] = (temp[i0 + c] + temp[i1 + c] * 2 + temp[i2 + c]) * 0.25;
        }
      }
    }
  }

  return { cols, rows, grid };
}

/**
 * Fast, halo-free 3×3 luminance unsharp pass applied ONLY on non-paper ink/edge pixels
 * (center lum < 245 and 4-neighbor contrast >= 10), keeping white paper backgrounds smooth
 * while sharpening handwritten strokes and printed text.
 */
function sharpenInkEdgesInPlace(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  isBw: boolean,
): void {
  if (width < 3 || height < 3) return;

  const pixelCount = width * height;
  const lumBuf = new Uint8Array(pixelCount);

  if (isBw) {
    for (let i = 0; i < pixelCount; i += 1) {
      lumBuf[i] = data[i * 4];
    }
  } else {
    for (let i = 0; i < pixelCount; i += 1) {
      const p = i * 4;
      lumBuf[i] = (0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2] + 0.5) | 0;
    }
  }

  const amount = 0.28;
  const rowMax = height - 1;
  const colMax = width - 1;

  for (let y = 1; y < rowMax; y += 1) {
    const row = y * width;
    for (let x = 1; x < colMax; x += 1) {
      const idx = row + x;
      const center = lumBuf[idx];
      if (center >= 245) continue;

      const top = lumBuf[idx - width];
      const bot = lumBuf[idx + width];
      const left = lumBuf[idx - 1];
      const right = lumBuf[idx + 1];

      let minN = center;
      let maxN = center;
      if (top < minN) minN = top;
      if (top > maxN) maxN = top;
      if (bot < minN) minN = bot;
      if (bot > maxN) maxN = bot;
      if (left < minN) minN = left;
      if (left > maxN) maxN = left;
      if (right < minN) minN = right;
      if (right > maxN) maxN = right;

      if (maxN - minN < 10) continue;

      const avg =
        (top + bot + left + right) * 0.15 +
        (lumBuf[idx - width - 1] +
          lumBuf[idx - width + 1] +
          lumBuf[idx + width - 1] +
          lumBuf[idx + width + 1]) *
          0.1;
      const delta = (center - avg) * amount;
      if (delta > -0.5 && delta < 0.5) continue;

      const p = idx * 4;
      if (isBw) {
        const next = center + delta;
        const clamped = next >= 255 ? 255 : next <= 0 ? 0 : (next + 0.5) | 0;
        data[p] = clamped;
        data[p + 1] = clamped;
        data[p + 2] = clamped;
      } else {
        const nr = data[p] + delta;
        const ng = data[p + 1] + delta;
        const nb = data[p + 2] + delta;
        data[p] = nr >= 255 ? 255 : nr <= 0 ? 0 : (nr + 0.5) | 0;
        data[p + 1] = ng >= 255 ? 255 : ng <= 0 ? 0 : (ng + 0.5) | 0;
        data[p + 2] = nb >= 255 ? 255 : nb <= 0 ? 0 : (nb + 0.5) | 0;
      }
    }
  }
}

/**
 * Applies a non-destructive document scanner filter directly onto Canvas `ImageData`.
 * - `'crisp-color'`: local paper-white normalization + legible ink lift + vivid pen/highlighter colors.
 * - `'scanner-bw'`: local illumination normalization + crisp anti-aliased high-contrast B/W ink.
 */
function applyScannerFilterToImageData(
  imageData: ImageData,
  filter: Exclude<ScannerFilter, 'original'>,
): void {
  const { data, width, height } = imageData;
  if (width === 0 || height === 0) return;

  const isBw = filter === 'scanner-bw';
  const channels: 1 | 3 = isBw ? 1 : 3;
  const { cols, rows, grid } = estimateBackgroundGrid(data, width, height, channels);

  // Precompute horizontal bilinear interpolation coordinates once
  const xIdx0 = new Int32Array(width);
  const xIdx1 = new Int32Array(width);
  const xFrac = new Float32Array(width);
  const scaleX = width > 1 ? (cols - 1) / (width - 1) : 0;
  for (let x = 0; x < width; x += 1) {
    const fx = x * scaleX;
    const i0 = Math.floor(fx);
    const i1 = i0 + 1 < cols ? i0 + 1 : cols - 1;
    xIdx0[x] = i0;
    xIdx1[x] = i1;
    xFrac[x] = fx - i0;
  }

  const scaleY = height > 1 ? (rows - 1) / (height - 1) : 0;

  if (isBw) {
    for (let y = 0; y < height; y += 1) {
      const fy = y * scaleY;
      const gy0 = Math.floor(fy);
      const gy1 = gy0 + 1 < rows ? gy0 + 1 : rows - 1;
      const ty = fy - gy0;
      const ity = 1 - ty;
      const row0 = gy0 * cols;
      const row1 = gy1 * cols;
      let p = y * width * 4;

      for (let x = 0; x < width; x += 1) {
        const gx0 = xIdx0[x];
        const gx1 = xIdx1[x];
        const tx = xFrac[x];
        const itx = 1 - tx;

        const topBg = grid[row0 + gx0] * itx + grid[row0 + gx1] * tx;
        const botBg = grid[row1 + gx0] * itx + grid[row1 + gx1] * tx;
        const bgLum = topBg * ity + botBg * ty;

        const lum = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
        const norm = lum / bgLum;
        const lutIdx = norm >= 1 ? 1024 : norm <= 0 ? 0 : (norm * 1024 + 0.5) | 0;
        const out = SCANNER_BW_LUT[lutIdx];

        data[p] = out;
        data[p + 1] = out;
        data[p + 2] = out;
        data[p + 3] = 255;
        p += 4;
      }
    }
    sharpenInkEdgesInPlace(data, width, height, true);
    return;
  }

  // 'crisp-color' (Documento Nítido)
  const satBoost = 1.18;
  for (let y = 0; y < height; y += 1) {
    const fy = y * scaleY;
    const gy0 = Math.floor(fy);
    const gy1 = gy0 + 1 < rows ? gy0 + 1 : rows - 1;
    const ty = fy - gy0;
    const ity = 1 - ty;
    const row0 = gy0 * cols;
    const row1 = gy1 * cols;
    let p = y * width * 4;

    for (let x = 0; x < width; x += 1) {
      const gx0 = xIdx0[x];
      const gx1 = xIdx1[x];
      const tx = xFrac[x];
      const itx = 1 - tx;

      const i00 = (row0 + gx0) * 3;
      const i10 = (row0 + gx1) * 3;
      const i01 = (row1 + gx0) * 3;
      const i11 = (row1 + gx1) * 3;

      const bgR = (grid[i00] * itx + grid[i10] * tx) * ity + (grid[i01] * itx + grid[i11] * tx) * ty;
      const bgG =
        (grid[i00 + 1] * itx + grid[i10 + 1] * tx) * ity +
        (grid[i01 + 1] * itx + grid[i11 + 1] * tx) * ty;
      const bgB =
        (grid[i00 + 2] * itx + grid[i10 + 2] * tx) * ity +
        (grid[i01 + 2] * itx + grid[i11 + 2] * tx) * ty;

      const nr = data[p] / bgR;
      const ng = data[p + 1] / bgG;
      const nb = data[p + 2] / bgB;

      const cr = CRISP_COLOR_LUT[nr >= 1 ? 1024 : nr <= 0 ? 0 : (nr * 1024 + 0.5) | 0];
      const cg = CRISP_COLOR_LUT[ng >= 1 ? 1024 : ng <= 0 ? 0 : (ng * 1024 + 0.5) | 0];
      const cb = CRISP_COLOR_LUT[nb >= 1 ? 1024 : nb <= 0 ? 0 : (nb * 1024 + 0.5) | 0];

      // Subtle saturation boost preserves vivid pen & highlighter inks while keeping white paper neutral
      const lum = 0.299 * cr + 0.587 * cg + 0.114 * cb;
      const fr = lum + (cr - lum) * satBoost;
      const fg = lum + (cg - lum) * satBoost;
      const fb = lum + (cb - lum) * satBoost;

      data[p] = fr >= 255 ? 255 : fr <= 0 ? 0 : (fr + 0.5) | 0;
      data[p + 1] = fg >= 255 ? 255 : fg <= 0 ? 0 : (fg + 0.5) | 0;
      data[p + 2] = fb >= 255 ? 255 : fb <= 0 ? 0 : (fb + 0.5) | 0;
      data[p + 3] = 255;
      p += 4;
    }
  }
  sharpenInkEdgesInPlace(data, width, height, false);
}

/**
 * Renders a decoded upright image to a Canvas at target dimensions, applies optional
 * scanner filtering, and returns the encoded Blob while immediately releasing Canvas memory.
 */
async function renderFilteredCanvasBlob(
  decoded: DecodedImageSource,
  maxEdge: number | null,
  filter: ScannerFilter,
  mimeType: 'image/jpeg' | 'image/png',
  quality: number,
): Promise<{ blob: Blob; width: number; height: number }> {
  let targetW = Math.max(1, Math.round(decoded.width));
  let targetH = Math.max(1, Math.round(decoded.height));

  if (maxEdge !== null) {
    const longest = Math.max(targetW, targetH);
    if (longest > maxEdge) {
      const ratio = maxEdge / longest;
      targetW = Math.max(1, Math.round(targetW * ratio));
      targetH = Math.max(1, Math.round(targetH * ratio));
    }
  }

  const runRender = async (w: number, h: number): Promise<{ blob: Blob; width: number; height: number }> => {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    try {
      const ctx = canvas.getContext('2d', { willReadFrequently: filter !== 'original' });
      if (!ctx) {
        throw new Error('El navegador no pudo inicializar el contexto gráfico 2D.');
      }

      // Fill pure white paper backdrop first so PNG/WebP transparency never turns black in JPEG
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(decoded.source, 0, 0, w, h);

      if (filter !== 'original') {
        const imageData = ctx.getImageData(0, 0, w, h);
        applyScannerFilterToImageData(imageData, filter);
        ctx.putImageData(imageData, 0, 0);
      }

      const blob = await canvasToBlob(canvas, mimeType, mimeType === 'image/jpeg' ? quality : undefined);
      return { blob, width: w, height: h };
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  };

  try {
    return await runRender(targetW, targetH);
  } catch (error) {
    // Graceful safety fallback if an extreme 48MP+ image exceeds mobile Safari's Canvas bitmap cap
    const longest = Math.max(targetW, targetH);
    let lastError: unknown = error;
    for (const fallbackEdge of [CANVAS_FALLBACK_MAX_EDGE, ...CANVAS_FALLBACK_STEPS]) {
      if (longest > fallbackEdge) {
        const ratio = fallbackEdge / longest;
        const safeW = Math.max(1, Math.round(targetW * ratio));
        const safeH = Math.max(1, Math.round(targetH * ratio));
        try {
          return await runRender(safeW, safeH);
        } catch (stepError) {
          lastError = stepError;
        }
      }
    }
    throw lastError;
  }
}

/**
 * Ingests a local image file (JPG, PNG, WebP, or HEIC/HEIF), parses EXIF orientation,
 * measures true upright dimensions, and returns a non-destructive `ImageItem`.
 */
export async function ingestImageFile(
  file: File,
  options?: IngestImageOptions,
): Promise<ImageItem> {
  const heic = await isHeicFile(file);
  let workingFile = file;

  if (heic) {
    options?.onStatus?.(`Convirtiendo HEIC: ${file.name}`);
    workingFile = await convertHeicToJpegFile(file);
  }

  const exifInfo = await parseExifOrientation(workingFile);
  const decoded = await decodeImageSource(workingFile);
  const uprightWidth = decoded.width;
  const uprightHeight = decoded.height;
  decoded.release();

  if (uprightWidth <= 0 || uprightHeight <= 0) {
    throw new Error(`La imagen "${file.name}" no tiene dimensiones válidas.`);
  }

  const originalUrl = URL.createObjectURL(workingFile);

  return {
    id: createId(),
    file: workingFile,
    name: file.name || workingFile.name || 'imagen.jpg',
    mimeType: workingFile.type || (heic ? 'image/jpeg' : 'image/jpeg'),
    sizeBytes: workingFile.size,
    width: uprightWidth,
    height: uprightHeight,
    rotation: 0,
    filter: 'original',
    originalUrl,
    filteredUrl: null,
    exifCorrected: exifInfo.needsCorrection,
    wasHeic: heic,
    isProcessingFilter: false,
  };
}

/**
 * Generates a fast thumbnail preview ObjectURL (max 960px longest edge) with the requested
 * non-destructive scanner filter applied. Returns `null` when filter is `'original'`.
 */
export async function generateFilteredPreviewUrl(
  item: ImageItem,
  filter: ScannerFilter,
): Promise<string | null> {
  if (filter === 'original') {
    return null;
  }

  const decoded = await decodeImageSource(item.file);
  try {
    const { blob } = await renderFilteredCanvasBlob(
      decoded,
      PREVIEW_MAX_EDGE,
      filter,
      'image/jpeg',
      PREVIEW_JPEG_QUALITY,
    );
    return URL.createObjectURL(blob);
  } finally {
    decoded.release();
  }
}

/**
 * Prepares an `ImageItem` for embedding into `pdf-lib` according to the active compression tier
 * and scanner filter:
 * - `'lossless'` + `'original'` + genuine non-mirrored JPEG/PNG -> returns EXACT raw bytes
 *   with zero recompression and zero resolution loss.
 * - Filtered, WebP, mirrored EXIF, or `'balanced'`/`'light'` -> processes via HTML5 Canvas
 *   (100% native resolution for `'lossless'`, max 2200px @ 0.82 for `'balanced'`,
 *   max 1450px @ 0.58 for `'light'`).
 */
export async function processImageForPdf(
  item: ImageItem,
  compression: CompressionLevel,
): Promise<ProcessedImageAsset> {
  const rawBuffer = await item.file.arrayBuffer();
  const rawBytes = new Uint8Array(rawBuffer);
  const format = detectImageFormatFromBytes(rawBytes);
  const exifInfo = format === 'jpeg' ? parseExifOrientationFromBuffer(rawBytes) : null;

  const canEmbedRawBytes =
    compression === 'lossless' &&
    item.filter === 'original' &&
    ((format === 'jpeg' && (!exifInfo || !exifInfo.flipHorizontal)) || format === 'png');

  if (canEmbedRawBytes) {
    const swaps = exifInfo?.swapsDimensions ?? false;
    return {
      kind: format === 'png' ? 'raw-png' : 'raw-jpg',
      bytes: rawBytes,
      rawWidth: swaps ? item.height : item.width,
      rawHeight: swaps ? item.width : item.height,
      exifRotationDegrees: exifInfo ? exifInfo.rotationDegrees : 0,
    };
  }

  // Canvas processing path (already auto-oriented upright via `from-image`)
  const decoded = await decodeImageSource(item.file);
  try {
    let maxEdge: number | null;
    let quality: number;
    let outputMime: 'image/jpeg' | 'image/png' = 'image/jpeg';

    if (compression === 'lossless') {
      // 100% native resolution — no downscaling
      maxEdge = null;
      quality = LOSSLESS_JPEG_QUALITY;
      if (format === 'png') {
        outputMime = 'image/png';
      }
    } else if (compression === 'balanced') {
      maxEdge = BALANCED_MAX_EDGE;
      quality = BALANCED_JPEG_QUALITY;
    } else {
      maxEdge = LIGHT_MAX_EDGE;
      quality = LIGHT_JPEG_QUALITY;
    }

    const { blob, width, height } = await renderFilteredCanvasBlob(
      decoded,
      maxEdge,
      item.filter,
      outputMime,
      quality,
    );

    const processedBytes = new Uint8Array(await blob.arrayBuffer());
    return {
      kind: outputMime === 'image/png' ? 'processed-png' : 'processed-jpg',
      bytes: processedBytes,
      rawWidth: width,
      rawHeight: height,
      exifRotationDegrees: 0,
    };
  } finally {
    decoded.release();
  }
}

/**
 * Estimates the resulting PDF size synchronously before the real PDF bytes finish generating.
 */
export function estimateImagesPdfSizeBytes(
  items: ImageItem[],
  compression: CompressionLevel,
): number {
  if (items.length === 0) return 0;

  // Base PDF catalog/structure overhead (~2.5 KB + ~650 B per page)
  let estimated = 2500 + items.length * 650;

  for (const item of items) {
    const longest = Math.max(item.width, item.height, 1);
    const pixels = Math.max(1, item.width * item.height);

    if (compression === 'lossless') {
      if (item.filter === 'original') {
        estimated += item.sizeBytes;
      } else {
        // High-quality native JPEG (0.97); B/W scans compress noticeably tighter than full color
        const bpp = item.filter === 'scanner-bw' ? 0.22 : 0.42;
        estimated += Math.max(item.sizeBytes * 0.55, Math.min(item.sizeBytes * 1.15, pixels * bpp));
      }
    } else if (compression === 'balanced') {
      const scale = longest > BALANCED_MAX_EDGE ? BALANCED_MAX_EDGE / longest : 1;
      const scaledPixels = pixels * scale * scale;
      const bpp = item.filter === 'scanner-bw' ? 0.14 : 0.22;
      estimated += Math.min(item.sizeBytes * 0.88, Math.max(22_000, scaledPixels * bpp));
    } else {
      const scale = longest > LIGHT_MAX_EDGE ? LIGHT_MAX_EDGE / longest : 1;
      const scaledPixels = pixels * scale * scale;
      const bpp = item.filter === 'scanner-bw' ? 0.075 : 0.11;
      estimated += Math.min(item.sizeBytes * 0.58, Math.max(12_000, scaledPixels * bpp));
    }
  }

  return Math.round(estimated);
}
