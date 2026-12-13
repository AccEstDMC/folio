import {
  PDFBool,
  PDFDocument,
  PDFName,
  PDFRawStream,
  PDFRef,
  degrees,
  rgb,
  type PDFImage,
} from 'pdf-lib';
import type {
  CompressionLevel,
  GeneratedPdfDocument,
  ImageItem,
  PageSizeMode,
  RotationDegrees,
} from '../types/app';
import { ensureExtension } from './format';
import { combineClockwiseRotations } from './exif';
import { processImageForPdf } from './imageProcessor';

/** ISO 216 A4 dimensions in PDF points (1 pt = 1/72 inch). */
export const A4_WIDTH_PT = 595.28;
export const A4_HEIGHT_PT = 841.89;
export const A4_MARGIN_PT = 10;

/** PDF 1.7 specification maximum MediaBox dimension in points (200 inches). */
const MAX_PDF_PAGE_PT = 14400;

/** 96 CSS px per inch -> 72 / 96 = 0.75 pt per px. */
const PX_TO_PT = 0.75;

export interface BuildPdfCancellationSignal {
  cancelled: boolean;
}

export interface BuildImagesPdfOptions {
  compression: CompressionLevel;
  pageSizeMode: PageSizeMode;
  filename: string;
  onProgress?: (completedPages: number, totalPages: number) => void;
  signal?: BuildPdfCancellationSignal;
}

export class PdfBuildCancelledError extends Error {
  constructor() {
    super('Generación de PDF cancelada.');
    this.name = 'PdfBuildCancelledError';
  }
}

interface DrawPlacement {
  x: number;
  y: number;
  width: number;
  height: number;
  rotateAngle: number;
}

function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, 0);
  });
}

/**
 * Forces `/Interpolate true` on the embedded image XObject (and its optional `/SMask`)
 * so PDF viewers (Chrome PDFium, Edge, Acrobat, PDF.js, mobile viewers) apply smooth
 * high-quality interpolation instead of nearest-neighbor pixelation at any zoom level.
 */
async function enablePdfImageInterpolation(
  pdfDoc: PDFDocument,
  image: PDFImage,
): Promise<void> {
  await image.embed();
  const xObject = pdfDoc.context.lookup(image.ref);
  if (xObject instanceof PDFRawStream) {
    xObject.dict.set(PDFName.of('Interpolate'), PDFBool.True);
    const smaskRef = xObject.dict.get(PDFName.of('SMask'));
    if (smaskRef instanceof PDFRef) {
      const smask = pdfDoc.context.lookup(smaskRef);
      if (smask instanceof PDFRawStream) {
        smask.dict.set(PDFName.of('Interpolate'), PDFBool.True);
      }
    }
  }
}

/**
 * Computes exact PDF bottom-left pivot coordinates (`x`, `y`) and counter-clockwise `rotateAngle`
 * so an embedded image of raw dimensions `(rawW, rawH)` rotated clockwise by `cwDegrees`
 * lands strictly centered inside `[bx, bx + boxW] × [by, by + boxH]` with zero clipping.
 */
function computeRotatedDrawPlacement(
  rawW: number,
  rawH: number,
  pageW: number,
  pageH: number,
  margin: number,
  cwDegrees: RotationDegrees,
): DrawPlacement {
  const isQuarterTurn = cwDegrees === 90 || cwDegrees === 270;
  const uprightW = isQuarterTurn ? rawH : rawW;
  const uprightH = isQuarterTurn ? rawW : rawH;

  const availW = Math.max(1, pageW - margin * 2);
  const availH = Math.max(1, pageH - margin * 2);
  const scale = Math.min(availW / uprightW, availH / uprightH);

  // Target upright bounding box centered on the page
  const boxW = uprightW * scale;
  const boxH = uprightH * scale;
  const bx = (pageW - boxW) / 2;
  const by = (pageH - boxH) / 2;

  // Unrotated drawn dimensions passed to pdf-lib `drawImage`
  const drawW = rawW * scale;
  const drawH = rawH * scale;

  switch (cwDegrees) {
    case 90:
      return {
        x: bx,
        y: by + drawW,
        width: drawW,
        height: drawH,
        rotateAngle: -90,
      };
    case 180:
      return {
        x: bx + drawW,
        y: by + drawH,
        width: drawW,
        height: drawH,
        rotateAngle: 180,
      };
    case 270:
      return {
        x: bx + drawH,
        y: by,
        width: drawW,
        height: drawH,
        rotateAngle: 90,
      };
    case 0:
    default:
      return {
        x: bx,
        y: by,
        width: drawW,
        height: drawH,
        rotateAngle: 0,
      };
  }
}

/**
 * Computes the PDF page size and margin for one image page.
 */
function computePageGeometry(
  uprightW: number,
  uprightH: number,
  pageSizeMode: PageSizeMode,
): { pageW: number; pageH: number; margin: number } {
  if (pageSizeMode === 'original-size') {
    let pageW = Math.max(1, uprightW * PX_TO_PT);
    let pageH = Math.max(1, uprightH * PX_TO_PT);

    const maxDim = Math.max(pageW, pageH);
    if (maxDim > MAX_PDF_PAGE_PT) {
      const capScale = MAX_PDF_PAGE_PT / maxDim;
      pageW *= capScale;
      pageH *= capScale;
    }

    return { pageW, pageH, margin: 0 };
  }

  // Default: 'a4-auto' — portrait if height >= width, landscape if width > height
  const isLandscape = uprightW > uprightH;
  return {
    pageW: isLandscape ? A4_HEIGHT_PT : A4_WIDTH_PT,
    pageH: isLandscape ? A4_WIDTH_PT : A4_HEIGHT_PT,
    margin: A4_MARGIN_PT,
  };
}

/**
 * Generates a real multi-page PDF strictly with `pdf-lib` (1 image = 1 page).
 * Uses lossless raw-byte embedding whenever `compression === 'lossless'` and `filter === 'original'`
 * on non-mirrored JPEGs/PNGs, and full-resolution Canvas processing otherwise.
 */
export async function buildPdfFromImages(
  items: ImageItem[],
  options: BuildImagesPdfOptions,
): Promise<GeneratedPdfDocument> {
  if (items.length === 0) {
    throw new Error('Agrega al menos una imagen para crear el PDF.');
  }

  const suggestedName = ensureExtension(options.filename, '.pdf', 'Deber_Academico');
  const pdfDoc = await PDFDocument.create();

  pdfDoc.setTitle(suggestedName.replace(/\.pdf$/i, ''));
  pdfDoc.setCreator('Folio');
  pdfDoc.setProducer('Folio — Motor PDF local');
  pdfDoc.setCreationDate(new Date());
  pdfDoc.setModificationDate(new Date());

  const total = items.length;

  for (let index = 0; index < total; index += 1) {
    if (options.signal?.cancelled) {
      throw new PdfBuildCancelledError();
    }

    const item = items[index];
    const asset = await processImageForPdf(item, options.compression);

    if (options.signal?.cancelled) {
      throw new PdfBuildCancelledError();
    }

    const embeddedImage =
      asset.kind === 'raw-png' || asset.kind === 'processed-png'
        ? await pdfDoc.embedPng(asset.bytes)
        : await pdfDoc.embedJpg(asset.bytes);

    await enablePdfImageInterpolation(pdfDoc, embeddedImage);

    const rawW = embeddedImage.width;
    const rawH = embeddedImage.height;
    const totalCwRotation = combineClockwiseRotations(asset.exifRotationDegrees, item.rotation);
    const isQuarterTurn = totalCwRotation === 90 || totalCwRotation === 270;
    const uprightW = isQuarterTurn ? rawH : rawW;
    const uprightH = isQuarterTurn ? rawW : rawH;

    const { pageW, pageH, margin } = computePageGeometry(
      uprightW,
      uprightH,
      options.pageSizeMode,
    );

    const placement = computeRotatedDrawPlacement(
      rawW,
      rawH,
      pageW,
      pageH,
      margin,
      totalCwRotation,
    );

    const page = pdfDoc.addPage([pageW, pageH]);

    // Crisp pure-white page backing prevents dark borders or transparent-PNG artifacts in viewers
    page.drawRectangle({
      x: 0,
      y: 0,
      width: pageW,
      height: pageH,
      color: rgb(1, 1, 1),
    });

    page.drawImage(embeddedImage, {
      x: placement.x,
      y: placement.y,
      width: placement.width,
      height: placement.height,
      rotate: degrees(placement.rotateAngle),
    });

    options.onProgress?.(index + 1, total);

    // Yield cooperatively between pages so UI remains responsive on mobile devices
    if (index + 1 < total) {
      await yieldToMainThread();
    }
  }

  if (options.signal?.cancelled) {
    throw new PdfBuildCancelledError();
  }

  const rawSavedBytes = await pdfDoc.save({ useObjectStreams: true });
  // Copy into a guaranteed ArrayBuffer-backed Uint8Array for strict TS BlobPart compatibility
  const bytes = new Uint8Array(rawSavedBytes.byteLength);
  bytes.set(rawSavedBytes);

  const blob = new Blob([bytes], { type: 'application/pdf' });

  return {
    bytes,
    blob,
    sizeBytes: bytes.byteLength,
    pageCount: total,
    suggestedName,
    source: 'images',
  };
}
