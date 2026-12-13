import { renderAsync, type Options as DocxPreviewOptions } from 'docx-preview';
import html2canvas from 'html2canvas';
import {
  PDFBool,
  PDFDocument,
  PDFName,
  PDFRawStream,
  PDFRef,
  type PDFImage,
} from 'pdf-lib';
import type { GeneratedPdfDocument } from '../types/app';
import { ensureExtension } from './format';

const A4_WIDTH_PT = 595.28;
const A4_HEIGHT_PT = 841.89;
const A4_ASPECT_RATIO = A4_HEIGHT_PT / A4_WIDTH_PT;
const DEFAULT_PAGE_WIDTH_PX = 794; // A4 at 96 DPI
const DEFAULT_PAGE_HEIGHT_PX = 1123;
const EXPORT_STYLE_ATTR = 'data-folio-docx-export-style';
const PNG_TO_JPEG_SIZE_THRESHOLD_BYTES = 1_600_000;
const JPEG_EXPORT_QUALITY = 0.95;

export const DOCX_PREVIEW_OPTIONS: Partial<DocxPreviewOptions> = {
  className: 'docx',
  inWrapper: true,
  breakPages: true,
  ignoreWidth: false,
  ignoreHeight: false,
  ignoreFonts: false,
  useBase64URL: true,
  renderHeaders: true,
  renderFooters: true,
  renderFootnotes: true,
  renderEndnotes: true,
};

export interface RenderedDocxMetrics {
  sectionCount: number;
  pageCount: number;
  naturalPageWidth: number;
  naturalPageHeight: number;
}

export interface DocxToPdfOptions {
  /** Desired output filename (extension ensured automatically). */
  suggestedName: string;
  /** Raw `.docx` bytes, used when rendering offscreen directly or as fallback. */
  docxBytes?: ArrayBuffer | Uint8Array;
  /** Already-rendered preview body host (cloned unscaled into an isolated export host). */
  sourceBody?: HTMLElement | null;
  /** Already-rendered preview style host associated with `sourceBody`. */
  sourceStyles?: HTMLElement | null;
  /** Capture pixel ratio for html2canvas. Defaults to 2.5 for crisp text legibility. */
  scale?: number;
  /** Progress callback fired during page rasterization and embedding. */
  onProgress?: (current: number, total: number) => void;
}

function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

async function waitForTwoFrames(): Promise<void> {
  await nextAnimationFrame();
  await nextAnimationFrame();
}

async function waitForImagesAndFonts(container: HTMLElement): Promise<void> {
  const images = Array.from(container.querySelectorAll('img'));

  const imagePromises = images.map(
    (img) =>
      new Promise<void>((resolve) => {
        const settle = () => {
          if (typeof img.decode === 'function') {
            img
              .decode()
              .then(() => resolve())
              .catch(() => resolve());
          } else {
            resolve();
          }
        };

        if (img.complete) {
          settle();
          return;
        }

        const timeoutId = window.setTimeout(() => resolve(), 3500);
        img.addEventListener(
          'load',
          () => {
            window.clearTimeout(timeoutId);
            settle();
          },
          { once: true },
        );
        img.addEventListener(
          'error',
          () => {
            window.clearTimeout(timeoutId);
            resolve();
          },
          { once: true },
        );
      }),
  );

  await Promise.all(imagePromises);

  if (document.fonts && typeof document.fonts.ready?.then === 'function') {
    await Promise.race([
      document.fonts.ready.then(() => undefined),
      new Promise<void>((resolve) => window.setTimeout(resolve, 1200)),
    ]);
  }
}

function getTargetSectionElements(container: HTMLElement): HTMLElement[] {
  const sections = Array.from(
    container.querySelectorAll<HTMLElement>('section.docx'),
  );
  if (sections.length > 0) {
    return sections;
  }

  const wrapper = container.querySelector<HTMLElement>('.docx-wrapper');
  if (wrapper) {
    return [wrapper];
  }

  return [container];
}

function parseSinglePageHeightPx(el: HTMLElement, naturalWidthPx: number): number {
  const computed = window.getComputedStyle(el);
  const minHeightPx = Number.parseFloat(computed.minHeight);

  if (Number.isFinite(minHeightPx) && minHeightPx >= 260 && minHeightPx <= 3200) {
    return minHeightPx;
  }

  return Math.round(naturalWidthPx * A4_ASPECT_RATIO);
}

function computeSliceCount(elHeight: number, singlePageHeight: number): number {
  if (singlePageHeight <= 0 || elHeight <= singlePageHeight * 1.08) {
    return 1;
  }
  return Math.max(1, Math.ceil(elHeight / singlePageHeight));
}

/**
 * Renders a `.docx` file into the provided body and style containers using
 * `docx-preview`, waits for images/fonts, and returns natural layout metrics.
 */
export async function renderDocxPreview(
  docxBytes: ArrayBuffer | Uint8Array,
  bodyContainer: HTMLElement,
  styleContainer: HTMLElement,
): Promise<RenderedDocxMetrics> {
  bodyContainer.innerHTML = '';
  styleContainer.innerHTML = '';

  const payload =
    docxBytes instanceof Uint8Array
      ? docxBytes.slice().buffer
      : docxBytes.slice(0);

  await renderAsync(payload, bodyContainer, styleContainer, DOCX_PREVIEW_OPTIONS);
  await waitForImagesAndFonts(bodyContainer);
  await waitForTwoFrames();

  const targets = getTargetSectionElements(bodyContainer);
  let maxPageWidth = 0;
  let firstPageHeight = DEFAULT_PAGE_HEIGHT_PX;
  let estimatedPageCount = 0;

  targets.forEach((target, index) => {
    const w = Math.max(target.offsetWidth, target.scrollWidth, DEFAULT_PAGE_WIDTH_PX);
    const h = Math.max(target.offsetHeight, target.scrollHeight, 1);
    const singlePageHeight = parseSinglePageHeightPx(target, w);

    if (w > maxPageWidth) {
      maxPageWidth = w;
    }
    if (index === 0) {
      firstPageHeight = singlePageHeight;
    }

    estimatedPageCount += computeSliceCount(h, singlePageHeight);
  });

  return {
    sectionCount: targets.length,
    pageCount: Math.max(1, estimatedPageCount),
    naturalPageWidth: maxPageWidth || DEFAULT_PAGE_WIDTH_PX,
    naturalPageHeight: firstPageHeight || DEFAULT_PAGE_HEIGHT_PX,
  };
}

function canvasToBytes(
  canvas: HTMLCanvasElement,
  mimeType: 'image/png' | 'image/jpeg',
  quality?: number,
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    if (typeof canvas.toBlob === 'function') {
      canvas.toBlob(
        (blob) => {
          if (!blob) {
            reject(new Error('No se pudo codificar la página capturada.'));
            return;
          }
          blob
            .arrayBuffer()
            .then((buffer) => resolve(new Uint8Array(buffer)))
            .catch(reject);
        },
        mimeType,
        quality,
      );
      return;
    }

    try {
      const dataUrl = canvas.toDataURL(mimeType, quality);
      const base64 = dataUrl.split(',')[1] ?? '';
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      resolve(bytes);
    } catch (error) {
      reject(error);
    }
  });
}

async function enableDocxPdfImageInterpolation(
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

async function embedCanvasAsPdfPage(
  pdfDoc: PDFDocument,
  canvas: HTMLCanvasElement,
  cssWidthPx: number,
  cssHeightPx: number,
): Promise<void> {
  // Prefer lossless PNG for razor-sharp Word typography; fall back to high-quality
  // JPEG only when a page contains dense photographic imagery that inflates PNG size.
  let imageFormat: 'png' | 'jpeg' = 'png';
  let imageBytes = await canvasToBytes(canvas, 'image/png');

  if (imageBytes.byteLength > PNG_TO_JPEG_SIZE_THRESHOLD_BYTES) {
    const jpegBytes = await canvasToBytes(canvas, 'image/jpeg', JPEG_EXPORT_QUALITY);
    if (jpegBytes.byteLength < imageBytes.byteLength * 0.72) {
      imageFormat = 'jpeg';
      imageBytes = jpegBytes;
    }
  }

  const embeddedImage =
    imageFormat === 'png'
      ? await pdfDoc.embedPng(imageBytes)
      : await pdfDoc.embedJpg(imageBytes);

  await enableDocxPdfImageInterpolation(pdfDoc, embeddedImage);

  const aspect = cssHeightPx > 0 && cssWidthPx > 0 ? cssHeightPx / cssWidthPx : A4_ASPECT_RATIO;
  const isLandscape = cssWidthPx > cssHeightPx * 1.05;

  let pageWidthPt: number;
  let pageHeightPt: number;

  if (!isLandscape && Math.abs(aspect - A4_ASPECT_RATIO) <= 0.045) {
    pageWidthPt = A4_WIDTH_PT;
    pageHeightPt = A4_HEIGHT_PT;
  } else if (isLandscape && Math.abs(aspect - 1 / A4_ASPECT_RATIO) <= 0.045) {
    pageWidthPt = A4_HEIGHT_PT;
    pageHeightPt = A4_WIDTH_PT;
  } else {
    // Preserve exact page aspect ratio anchored to standard A4 width (or height for landscape).
    if (isLandscape) {
      pageWidthPt = A4_HEIGHT_PT;
      pageHeightPt = Math.max(200, pageWidthPt * aspect);
    } else {
      pageWidthPt = A4_WIDTH_PT;
      pageHeightPt = Math.max(200, pageWidthPt * aspect);
    }
  }

  const page = pdfDoc.addPage([pageWidthPt, pageHeightPt]);
  page.drawImage(embeddedImage, {
    x: 0,
    y: 0,
    width: pageWidthPt,
    height: pageHeightPt,
  });
}

function createExportResetStyleElement(): HTMLStyleElement {
  const styleEl = document.createElement('style');
  styleEl.setAttribute(EXPORT_STYLE_ATTR, 'true');
  styleEl.textContent = `
    .docx-wrapper {
      background: #ffffff !important;
      padding: 0 !important;
      margin: 0 !important;
      align-items: flex-start !important;
    }
    .docx-wrapper > section.docx {
      background: #ffffff !important;
      box-shadow: none !important;
      border: none !important;
      border-radius: 0 !important;
      margin: 0 !important;
    }
  `;
  return styleEl;
}

function createFontMetricsFixStyleElement(): HTMLStyleElement {
  // html2canvas v1.4.1 computes text baselines via `new FontMetrics(document)`
  // by inserting `<span>` + 1x1 gif `<img>` into the host `document.body`.
  // Tailwind Preflight sets `img { display: block }`, which pushes the 1x1 probe
  // onto the next line and shifts all rendered text downward into table borders.
  const styleEl = document.createElement('style');
  styleEl.setAttribute('data-folio-h2c-fontmetrics-fix', 'true');
  styleEl.textContent = `
    body > div > img[width="1"][height="1"][src^="data:image/gif"] {
      display: inline !important;
    }
  `;
  return styleEl;
}

/**
 * Converts a Word (`.docx`) document into a crisp multi-page `GeneratedPdfDocument`
 * completely client-side. Always renders/clones into an unscaled offscreen host so
 * mobile viewport scaling never degrades export resolution or crops pages.
 */
export async function convertDocxToPdf(
  options: DocxToPdfOptions,
): Promise<GeneratedPdfDocument> {
  const {
    suggestedName,
    docxBytes,
    sourceBody,
    sourceStyles,
    scale = 2.5,
    onProgress,
  } = options;

  const finalName = ensureExtension(suggestedName, '.pdf', 'Documento');

  // Create an isolated, unscaled offscreen container so exports are always
  // full desktop-grade natural layout regardless of screen width or preview zoom.
  const offscreenHost = document.createElement('div');
  offscreenHost.setAttribute('aria-hidden', 'true');
  offscreenHost.style.position = 'fixed';
  offscreenHost.style.left = '-24000px';
  offscreenHost.style.top = '0';
  offscreenHost.style.width = 'max-content';
  offscreenHost.style.minWidth = '1200px';
  offscreenHost.style.background = '#ffffff';
  offscreenHost.style.color = '#111827';
  offscreenHost.style.pointerEvents = 'none';
  offscreenHost.style.opacity = '1';
  offscreenHost.style.zIndex = '-1';
  offscreenHost.style.transform = 'none';

  const exportStyleHost = document.createElement('div');
  const exportBodyHost = document.createElement('div');
  offscreenHost.appendChild(exportStyleHost);
  offscreenHost.appendChild(exportBodyHost);
  document.body.appendChild(offscreenHost);

  const fontMetricsFixStyle = createFontMetricsFixStyleElement();
  document.head.appendChild(fontMetricsFixStyle);

  try {
    const canCloneExisting = Boolean(sourceBody && sourceBody.childElementCount > 0);

    if (canCloneExisting && sourceBody) {
      if (sourceStyles) {
        const styleNodes = Array.from(sourceStyles.querySelectorAll('style'));
        for (const node of styleNodes) {
          const clonedStyle = node.cloneNode(true) as HTMLStyleElement;
          clonedStyle.setAttribute(EXPORT_STYLE_ATTR, 'true');
          exportStyleHost.appendChild(clonedStyle);
        }
      }

      const clonedBodyChildren = Array.from(sourceBody.childNodes);
      for (const child of clonedBodyChildren) {
        const cloned = child.cloneNode(true);
        if (cloned instanceof HTMLStyleElement) {
          cloned.setAttribute(EXPORT_STYLE_ATTR, 'true');
          exportStyleHost.appendChild(cloned);
        } else {
          exportBodyHost.appendChild(cloned);
        }
      }

      // Also mark any nested <style> tags emitted directly inside bodyContainer.
      exportBodyHost.querySelectorAll('style').forEach((styleNode) => {
        styleNode.setAttribute(EXPORT_STYLE_ATTR, 'true');
      });
    } else if (docxBytes) {
      const payload =
        docxBytes instanceof Uint8Array
          ? docxBytes.slice().buffer
          : docxBytes.slice(0);
      await renderAsync(payload, exportBodyHost, exportStyleHost, DOCX_PREVIEW_OPTIONS);
      exportStyleHost.querySelectorAll('style').forEach((styleNode) => {
        styleNode.setAttribute(EXPORT_STYLE_ATTR, 'true');
      });
      exportBodyHost.querySelectorAll('style').forEach((styleNode) => {
        styleNode.setAttribute(EXPORT_STYLE_ATTR, 'true');
      });
    } else {
      throw new Error('No hay contenido de documento Word disponible para convertir.');
    }

    exportStyleHost.appendChild(createExportResetStyleElement());

    await waitForImagesAndFonts(exportBodyHost);
    await waitForTwoFrames();

    const targets = getTargetSectionElements(exportBodyHost);
    if (targets.length === 0) {
      throw new Error('No se detectaron páginas renderizadas en el documento Word.');
    }

    // Measure every target section up front so progress reporting is exact.
    const capturePlan = targets.map((element) => {
      const cssWidth = Math.max(1, Math.ceil(Math.max(element.offsetWidth, element.scrollWidth)));
      const cssHeight = Math.max(1, Math.ceil(Math.max(element.offsetHeight, element.scrollHeight)));
      const singlePageHeight = parseSinglePageHeightPx(element, cssWidth);
      const slices = computeSliceCount(cssHeight, singlePageHeight);
      return { element, cssWidth, cssHeight, singlePageHeight, slices };
    });

    const totalPdfPages = capturePlan.reduce((sum, item) => sum + item.slices, 0);
    let completedPages = 0;
    onProgress?.(0, totalPdfPages);

    const pdfDoc = await PDFDocument.create();

    for (const item of capturePlan) {
      const { element, cssWidth, cssHeight, singlePageHeight, slices } = item;

      // Guard canvas dimensions against extreme browser limits on very long sections.
      const maxCanvasHeight = 15_000;
      const safeScale =
        cssHeight * scale > maxCanvasHeight
          ? Math.max(1, maxCanvasHeight / cssHeight)
          : scale;

      const capturedCanvas = await html2canvas(element, {
        scale: safeScale,
        backgroundColor: '#ffffff',
        useCORS: true,
        logging: false,
        width: cssWidth,
        height: cssHeight,
        windowWidth: Math.max(1200, cssWidth + 80),
        windowHeight: Math.max(1200, cssHeight + 80),
        scrollX: 0,
        scrollY: 0,
        onclone: (clonedDoc) => {
          // Strip app/Tailwind stylesheets (which may contain oklch()/color-mix()
          // unsupported by html2canvas v1.4) while preserving all docx-preview styles.
          clonedDoc
            .querySelectorAll(`style:not([${EXPORT_STYLE_ATTR}="true"]), link[rel="stylesheet"]`)
            .forEach((node) => node.remove());

          const exportStyles = Array.from(
            clonedDoc.querySelectorAll(`style[${EXPORT_STYLE_ATTR}="true"]`),
          );
          for (const styleNode of exportStyles) {
            clonedDoc.head.appendChild(styleNode);
          }

          // Restore safe hex-only Preflight & sans-serif defaults BEFORE docx-preview
          // styles so layout metrics, fonts, headings, and tables match the live preview.
          const baseStyle = clonedDoc.createElement('style');
          baseStyle.textContent = `
            *, *::before, *::after {
              box-sizing: border-box;
            }
            html, body {
              margin: 0 !important;
              padding: 0 !important;
              background: #ffffff !important;
              color: #111827 !important;
              font-family: "Inter", "Plus Jakarta Sans", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Calibri, Arial, sans-serif;
              line-height: 1.5;
              -webkit-font-smoothing: antialiased;
            }
            h1, h2, h3, h4, h5, h6, p, figure, blockquote, dl, dd {
              margin: 0;
            }
            table {
              text-indent: 0;
              border-color: inherit;
              border-collapse: collapse;
            }
            img, svg {
              display: inline-block;
              vertical-align: baseline;
            }
          `;
          clonedDoc.head.prepend(baseStyle);
        },
      });

      try {
        if (slices === 1) {
          await embedCanvasAsPdfPage(pdfDoc, capturedCanvas, cssWidth, cssHeight);
          completedPages += 1;
          onProgress?.(completedPages, totalPdfPages);
          await nextAnimationFrame();
        } else {
          const actualScaleY = capturedCanvas.height / cssHeight;
          const sliceSourceHeight = Math.max(1, Math.round(singlePageHeight * actualScaleY));

          for (let sliceIdx = 0; sliceIdx < slices; sliceIdx += 1) {
            const srcY = sliceIdx * sliceSourceHeight;
            const remainingHeight = Math.max(0, capturedCanvas.height - srcY);
            if (remainingHeight <= 2) {
              completedPages += 1;
              onProgress?.(completedPages, totalPdfPages);
              continue;
            }

            const drawHeight = Math.min(sliceSourceHeight, remainingHeight);
            const sliceCanvas = document.createElement('canvas');
            sliceCanvas.width = capturedCanvas.width;
            sliceCanvas.height = sliceSourceHeight;

            try {
              const ctx = sliceCanvas.getContext('2d');
              if (!ctx) {
                throw new Error('No se pudo inicializar el lienzo de paginación.');
              }
              ctx.fillStyle = '#ffffff';
              ctx.fillRect(0, 0, sliceCanvas.width, sliceCanvas.height);
              ctx.drawImage(
                capturedCanvas,
                0,
                srcY,
                capturedCanvas.width,
                drawHeight,
                0,
                0,
                sliceCanvas.width,
                drawHeight,
              );

              await embedCanvasAsPdfPage(pdfDoc, sliceCanvas, cssWidth, singlePageHeight);
            } finally {
              sliceCanvas.width = 0;
              sliceCanvas.height = 0;
            }

            completedPages += 1;
            onProgress?.(completedPages, totalPdfPages);
            await nextAnimationFrame();
          }
        }
      } finally {
        capturedCanvas.width = 0;
        capturedCanvas.height = 0;
      }
    }

    const savedBytes = await pdfDoc.save();
    const pdfBytes = new Uint8Array(savedBytes);
    const pdfBlob = new Blob([pdfBytes], { type: 'application/pdf' });

    return {
      bytes: pdfBytes,
      blob: pdfBlob,
      sizeBytes: pdfBytes.byteLength,
      pageCount: pdfDoc.getPageCount(),
      suggestedName: finalName,
      source: 'word',
    };
  } finally {
    fontMetricsFixStyle.remove();
    offscreenHost.remove();
  }
}
