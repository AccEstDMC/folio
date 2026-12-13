import * as pdfjsLib from 'pdfjs-dist';
import type {
  PDFDocumentProxy,
  PDFPageProxy,
  PageViewport,
  RenderTask,
} from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

// Configure PDF.js to always use the locally bundled Vite worker asset (never a CDN).
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export { pdfjsLib };
export type { PDFDocumentProxy, PDFPageProxy, PageViewport, RenderTask };

export interface RenderPdfPageOptions {
  /** Rendering intent forwarded to PDF.js ('display' or 'print'). Defaults to 'display'. */
  intent?: 'display' | 'print';
  /** Optional backing-store pixel ratio multiplier (defaults to 1 so scale directly sets canvas pixels). */
  devicePixelRatio?: number;
  /** Optional cap for the maximum rendered width or height in pixels to prevent mobile OOM. */
  maxPixelDimension?: number;
  /** Optional cap for total canvas pixel count (width * height). */
  maxTotalPixels?: number;
  /** Canvas background fill color. Defaults to '#ffffff'. */
  background?: string;
}

export interface RenderedPdfPageMetrics {
  width: number;
  height: number;
  cssWidth: number;
  cssHeight: number;
  effectiveScale: number;
}

/**
 * Loads a PDF document from raw bytes using a defensive copy so PDF.js worker
 * buffer transfer never detaches the caller's Uint8Array.
 */
export async function loadPdfDocument(
  bytes: Uint8Array,
): Promise<PDFDocumentProxy> {
  const defensiveCopy = bytes.slice();
  const loadingTask = pdfjsLib.getDocument({
    data: defensiveCopy,
    useSystemFonts: true,
  });

  return loadingTask.promise;
}

/**
 * Releases worker and document resources for a loaded PDFDocumentProxy (pdfjs-dist v6 safe).
 */
export async function destroyPdfDocument(pdf: PDFDocumentProxy): Promise<void> {
  try {
    await pdf.cleanup();
  } finally {
    await pdf.loadingTask.destroy();
  }
}

/**
 * Renders a 1-indexed PDF page onto the target HTMLCanvasElement at the requested scale.
 * Safely cleans up PDF.js page resources after rendering.
 */
export async function renderPdfPageToCanvas(
  pdf: PDFDocumentProxy,
  pageNumber: number,
  canvas: HTMLCanvasElement,
  scale = 1.5,
  options: RenderPdfPageOptions = {},
): Promise<RenderedPdfPageMetrics> {
  const {
    intent = 'display',
    devicePixelRatio = 1,
    maxPixelDimension,
    maxTotalPixels,
    background = '#ffffff',
  } = options;

  const page = await pdf.getPage(pageNumber);

  try {
    const dpr = Math.max(1, devicePixelRatio);
    let effectiveScale = Math.max(0.1, scale);
    const baseViewport = page.getViewport({ scale: 1 });

    if (maxPixelDimension && maxPixelDimension > 0) {
      const maxBaseSide = Math.max(baseViewport.width, baseViewport.height);
      if (maxBaseSide > 0 && maxBaseSide * effectiveScale * dpr > maxPixelDimension) {
        effectiveScale = maxPixelDimension / (maxBaseSide * dpr);
      }
    }

    if (maxTotalPixels && maxTotalPixels > 0) {
      const baseArea = baseViewport.width * baseViewport.height;
      const projectedArea = baseArea * effectiveScale * effectiveScale * dpr * dpr;
      if (baseArea > 0 && projectedArea > maxTotalPixels) {
        effectiveScale = Math.sqrt(maxTotalPixels / (baseArea * dpr * dpr));
      }
    }

    const renderViewport = page.getViewport({ scale: effectiveScale * dpr });
    const pixelWidth = Math.max(1, Math.round(renderViewport.width));
    const pixelHeight = Math.max(1, Math.round(renderViewport.height));
    const cssWidth = renderViewport.width / dpr;
    const cssHeight = renderViewport.height / dpr;

    canvas.width = pixelWidth;
    canvas.height = pixelHeight;

    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
    }

    const renderTask = page.render({
      canvas,
      viewport: renderViewport,
      intent,
      background,
    });

    await renderTask.promise;

    return {
      width: pixelWidth,
      height: pixelHeight,
      cssWidth,
      cssHeight,
      effectiveScale,
    };
  } finally {
    page.cleanup();
  }
}
