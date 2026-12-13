import html2canvas from 'html2canvas';
import {
  destroyPdfDocument,
  loadPdfDocument,
  renderPdfPageToCanvas,
} from './pdfWorker';

const PRINT_ROOT_ID = 'folio-print-root';
const PRINT_SCALE = 4;
const PRINT_MAX_DIMENSION = 4200;
const PRINT_MAX_PIXELS = 15_000_000;
const FALLBACK_CLEANUP_MS = 5 * 60 * 1000;

let activePrintCleanup: (() => void) | null = null;

function canvasToImageUrl(canvas: HTMLCanvasElement): Promise<{ url: string; revoke: boolean }> {
  return new Promise((resolve, reject) => {
    if (typeof canvas.toBlob === 'function') {
      canvas.toBlob(
        (blob) => {
          if (blob) {
            resolve({ url: URL.createObjectURL(blob), revoke: true });
            return;
          }
          try {
            resolve({ url: canvas.toDataURL('image/png'), revoke: false });
          } catch (error) {
            reject(error);
          }
        },
        'image/png',
      );
      return;
    }

    try {
      resolve({ url: canvas.toDataURL('image/png'), revoke: false });
    } catch (error) {
      reject(error);
    }
  });
}

function waitForImageReady(img: HTMLImageElement): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      if (typeof img.decode === 'function') {
        img
          .decode()
          .then(() => resolve())
          .catch(() => resolve());
      } else {
        resolve();
      }
    };

    if (img.complete && img.naturalWidth > 0) {
      finish();
      return;
    }

    img.addEventListener('load', finish, { once: true });
    img.addEventListener('error', () => resolve(), { once: true });
  });
}

function nextTwoAnimationFrames(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => resolve());
    });
  });
}

async function mountAndPrintPageImages(
  images: Array<{ url: string; revoke: boolean; alt: string }>,
  title?: string,
): Promise<void> {
  if (activePrintCleanup) {
    activePrintCleanup();
    activePrintCleanup = null;
  }

  const existing = document.getElementById(PRINT_ROOT_ID);
  if (existing) {
    existing.remove();
  }

  const printRoot = document.createElement('div');
  printRoot.id = PRINT_ROOT_ID;
  printRoot.setAttribute('aria-hidden', 'true');

  const imgElements: HTMLImageElement[] = [];

  for (const item of images) {
    const pageWrapper = document.createElement('div');
    pageWrapper.className = 'folio-print-page';

    const img = document.createElement('img');
    img.src = item.url;
    img.alt = item.alt;
    img.decoding = 'sync';
    img.loading = 'eager';

    pageWrapper.appendChild(img);
    printRoot.appendChild(pageWrapper);
    imgElements.push(img);
  }

  document.body.appendChild(printRoot);

  const previousTitle = document.title;
  const trimmedTitle = title?.trim();
  if (trimmedTitle) {
    document.title = trimmedTitle;
  }

  let cleanedUp = false;
  let fallbackTimerId: number | null = null;
  const mediaQuery =
    typeof window.matchMedia === 'function' ? window.matchMedia('print') : null;

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;

    window.removeEventListener('afterprint', cleanup);
    if (mediaQuery) {
      mediaQuery.removeEventListener('change', onMediaChange);
    }
    if (fallbackTimerId !== null) {
      window.clearTimeout(fallbackTimerId);
      fallbackTimerId = null;
    }

    printRoot.remove();

    for (const item of images) {
      if (item.revoke) {
        URL.revokeObjectURL(item.url);
      }
    }

    if (trimmedTitle && document.title === trimmedTitle) {
      document.title = previousTitle;
    }

    if (activePrintCleanup === cleanup) {
      activePrintCleanup = null;
    }
  };

  const onMediaChange = (event: MediaQueryListEvent) => {
    if (!event.matches) {
      cleanup();
    }
  };

  activePrintCleanup = cleanup;
  window.addEventListener('afterprint', cleanup, { once: true });
  if (mediaQuery) {
    mediaQuery.addEventListener('change', onMediaChange);
  }
  fallbackTimerId = window.setTimeout(cleanup, FALLBACK_CLEANUP_MS);

  try {
    await Promise.all(imgElements.map((img) => waitForImageReady(img)));
    await nextTwoAnimationFrames();
    window.print();
  } catch (error) {
    cleanup();
    throw error;
  }
}

/**
 * Renders every page of a PDF at crisp print resolution into a dedicated
 * `#folio-print-root` outside `#root`, prints pure-white pages with zero dark
 * UI chrome, and cleans up ObjectURLs automatically after printing.
 */
export async function printPdfDocument(
  bytes: Uint8Array,
  title?: string,
): Promise<void> {
  const pdf = await loadPdfDocument(bytes);
  const renderedImages: Array<{ url: string; revoke: boolean; alt: string }> = [];

  try {
    for (let pageNum = 1; pageNum <= pdf.numPages; pageNum += 1) {
      const canvas = document.createElement('canvas');
      try {
        await renderPdfPageToCanvas(pdf, pageNum, canvas, PRINT_SCALE, {
          intent: 'print',
          maxPixelDimension: PRINT_MAX_DIMENSION,
          maxTotalPixels: PRINT_MAX_PIXELS,
          background: '#ffffff',
        });

        const imageAsset = await canvasToImageUrl(canvas);
        renderedImages.push({
          ...imageAsset,
          alt: `Página ${pageNum} de ${pdf.numPages}`,
        });
      } finally {
        // Release backing bitmap memory immediately before processing the next page.
        canvas.width = 0;
        canvas.height = 0;
      }
    }
  } catch (error) {
    for (const item of renderedImages) {
      if (item.revoke) {
        URL.revokeObjectURL(item.url);
      }
    }
    throw error;
  } finally {
    await destroyPdfDocument(pdf);
  }

  if (renderedImages.length === 0) {
    throw new Error('El PDF no contiene páginas para imprimir.');
  }

  await mountAndPrintPageImages(renderedImages, title);
}

/**
 * Opens the generated PDF Blob in a new browser tab so mobile users can print
 * or share via the OS native PDF viewer (AirPrint / Android Print Service).
 * Returns `true` if the window opened, or `false` if blocked by the browser.
 */
export function openPdfBlobForMobilePrint(blob: Blob): boolean {
  const pdfBlob =
    blob.type === 'application/pdf'
      ? blob
      : new Blob([blob], { type: 'application/pdf' });

  const url = URL.createObjectURL(pdfBlob);
  const openedWindow = window.open(url, '_blank');

  if (!openedWindow) {
    URL.revokeObjectURL(url);
    return false;
  }

  try {
    openedWindow.opener = null;
  } catch {
    // Ignore cross-context restrictions if any.
  }

  // Keep ObjectURL alive long enough for native viewing/AirPrint, then release.
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, FALLBACK_CLEANUP_MS);

  return true;
}

/**
 * Captures a rendered DOCX preview container (or its individual page sections)
 * onto crisp white pages and prints them via `#folio-print-root` with zero dark UI chrome.
 */
export async function printDocxContainer(
  container: HTMLElement,
  title?: string,
): Promise<void> {
  const pageElements = Array.from(
    container.querySelectorAll<HTMLElement>(
      'section.docx, [data-folio-docx-page="true"]',
    ),
  );
  const targets = pageElements.length > 0 ? pageElements : [container];
  const renderedImages: Array<{ url: string; revoke: boolean; alt: string }> = [];

  try {
    for (let index = 0; index < targets.length; index += 1) {
      const target = targets[index];
      const canvas = await html2canvas(target, {
        scale: 2.5,
        backgroundColor: '#ffffff',
        useCORS: true,
        logging: false,
      });

      try {
        const imageAsset = await canvasToImageUrl(canvas);
        renderedImages.push({
          ...imageAsset,
          alt: `Página ${index + 1} de ${targets.length}`,
        });
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
    }
  } catch (error) {
    for (const item of renderedImages) {
      if (item.revoke) {
        URL.revokeObjectURL(item.url);
      }
    }
    throw error;
  }

  await mountAndPrintPageImages(renderedImages, title);
}
