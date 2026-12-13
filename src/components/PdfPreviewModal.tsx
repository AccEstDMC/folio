import { useCallback, useEffect, useRef, useState } from 'react';
import { useGSAP } from '@gsap/react';
import gsap from 'gsap';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  FileText,
  Loader2,
  Maximize2,
  Minus,
  Pencil,
  Plus,
  Printer,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { downloadBlob, ensureExtension, formatBytes } from '../lib/format';
import {
  destroyPdfDocument,
  loadPdfDocument,
  renderPdfPageToCanvas,
  type PDFDocumentProxy,
} from '../lib/pdfWorker';
import { openPdfBlobForMobilePrint, printPdfDocument } from '../lib/printPdf';
import type { GeneratedPdfDocument } from '../types/app';

gsap.registerPlugin(useGSAP);

export interface PdfPreviewModalProps {
  document: GeneratedPdfDocument | null;
  onClose: () => void;
}

const MIN_ZOOM = 50;
const MAX_ZOOM = 300;
const ZOOM_STEP = 25;
const DESKTOP_FIT_MAX_WIDTH = 820;

function clampZoom(value: number): number {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(value)));
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export function PdfPreviewModal({ document: pdfDoc, onClose }: PdfPreviewModalProps) {
  const modalRootRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const pdfProxyRef = useRef<PDFDocumentProxy | null>(null);
  const renderSeqRef = useRef(0);
  const renderQueueRef = useRef<Promise<void>>(Promise.resolve());
  const isClosingRef = useRef(false);

  const [pdfReadyVersion, setPdfReadyVersion] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [currentPage, setCurrentPage] = useState(1);
  const [zoomPercent, setZoomPercent] = useState(100);
  const [isFitMode, setIsFitMode] = useState(true);
  const [stageWidth, setStageWidth] = useState(0);
  const [filenameInput, setFilenameInput] = useState('');
  const [isLoadingDoc, setIsLoadingDoc] = useState(false);
  const [isRenderingPage, setIsRenderingPage] = useState(false);
  const [hasRenderedPage, setHasRenderedPage] = useState(false);
  const [isPrinting, setIsPrinting] = useState(false);
  const [renderError, setRenderError] = useState<string | null>(null);

  const isOpen = pdfDoc !== null;

  // GSAP modal entrance + contextSafe exit animation
  const { contextSafe } = useGSAP(
    () => {
      if (!isOpen || !backdropRef.current || !dialogRef.current) return;
      isClosingRef.current = false;

      if (prefersReducedMotion()) {
        gsap.fromTo(
          backdropRef.current,
          { opacity: 0 },
          { opacity: 1, duration: 0.14, ease: 'power1.out' },
        );
        gsap.fromTo(
          dialogRef.current,
          { opacity: 0 },
          { opacity: 1, duration: 0.14, ease: 'power1.out' },
        );
        return;
      }

      gsap.fromTo(
        backdropRef.current,
        { opacity: 0 },
        { opacity: 1, duration: 0.18, ease: 'power2.out' },
      );
      gsap.fromTo(
        dialogRef.current,
        { opacity: 0, scale: 0.96, y: 10 },
        {
          opacity: 1,
          scale: 1,
          y: 0,
          duration: 0.22,
          ease: 'power3.out',
          clearProps: 'transform',
        },
      );
    },
    { scope: modalRootRef, dependencies: [isOpen] },
  );

  const handleRequestClose = contextSafe(() => {
    if (isClosingRef.current) return;
    isClosingRef.current = true;

    if (!backdropRef.current || !dialogRef.current) {
      onClose();
      return;
    }

    if (prefersReducedMotion()) {
      gsap.to([backdropRef.current, dialogRef.current], {
        opacity: 0,
        duration: 0.12,
        ease: 'power1.out',
        onComplete: onClose,
      });
      return;
    }

    gsap.to(backdropRef.current, {
      opacity: 0,
      duration: 0.15,
      ease: 'power2.out',
    });
    gsap.to(dialogRef.current, {
      opacity: 0,
      scale: 0.97,
      y: 6,
      duration: 0.15,
      ease: 'power2.out',
      onComplete: onClose,
    });
  });

  // Lock body scroll while preview modal is open
  useEffect(() => {
    if (!isOpen) return;

    const previousOverflow = window.document.body.style.overflow;
    window.document.body.style.overflow = 'hidden';

    return () => {
      window.document.body.style.overflow = previousOverflow;
    };
  }, [isOpen]);

  // Track stage container width cleanly for responsive "Ajustar" fit scaling
  useEffect(() => {
    if (!isOpen || !stageRef.current) return;

    const el = stageRef.current;
    const updateWidth = () => {
      setStageWidth(el.clientWidth);
    };
    updateWidth();

    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(updateWidth);
      observer.observe(el);
      return () => observer.disconnect();
    }

    window.addEventListener('resize', updateWidth);
    return () => window.removeEventListener('resize', updateWidth);
  }, [isOpen]);

  // Load PDFDocumentProxy and strictly destroy on document change or unmount
  useEffect(() => {
    if (!pdfDoc) return;

    let cancelled = false;
    let loadedProxy: PDFDocumentProxy | null = null;

    setFilenameInput(pdfDoc.suggestedName);
    setTotalPages(Math.max(1, pdfDoc.pageCount));
    setCurrentPage(1);
    setZoomPercent(100);
    setIsFitMode(true);
    setRenderError(null);
    setHasRenderedPage(false);
    setIsLoadingDoc(true);

    const load = async () => {
      try {
        const proxy = await loadPdfDocument(pdfDoc.bytes);
        if (cancelled) {
          await destroyPdfDocument(proxy);
          return;
        }
        loadedProxy = proxy;
        pdfProxyRef.current = proxy;
        setTotalPages(proxy.numPages);
        setCurrentPage(1);
        setIsLoadingDoc(false);
        setPdfReadyVersion((v) => v + 1);
      } catch (error) {
        if (cancelled) return;
        console.error('Error loading PDF for preview:', error);
        setRenderError('No se pudo renderizar la vista previa de este PDF.');
        setIsLoadingDoc(false);
      }
    };

    void load();

    return () => {
      cancelled = true;
      renderSeqRef.current += 1;

      const proxyToDestroy = loadedProxy ?? pdfProxyRef.current;
      if (pdfProxyRef.current === proxyToDestroy) {
        pdfProxyRef.current = null;
      }

      if (proxyToDestroy) {
        // Wait for any in-flight page render before destroying worker resources
        void renderQueueRef.current
          .catch(() => undefined)
          .finally(() => destroyPdfDocument(proxyToDestroy).catch(() => undefined));
      }
    };
  }, [pdfDoc]);

  // Render active page onto HiDPI canvas with serialized latest-wins queue (zero overlap / flicker)
  useEffect(() => {
    const proxy = pdfProxyRef.current;
    if (!isOpen || !proxy || pdfReadyVersion === 0) return;

    const mySeq = ++renderSeqRef.current;
    let cancelled = false;

    const runRender = async () => {
      if (cancelled || renderSeqRef.current !== mySeq) return;
      if (pdfProxyRef.current !== proxy) return;

      setIsRenderingPage(true);
      setRenderError(null);

      const offscreenCanvas = window.document.createElement('canvas');

      try {
        const safePage = Math.max(1, Math.min(currentPage, proxy.numPages));
        const page = await proxy.getPage(safePage);
        const baseViewport = page.getViewport({ scale: 1 });
        page.cleanup();

        if (cancelled || renderSeqRef.current !== mySeq) return;

        const containerW = stageWidth > 0 ? stageWidth : window.innerWidth;
        const horizontalPadding = containerW < 640 ? 24 : 56;
        const usableWidth = Math.max(240, containerW - horizontalPadding);
        const targetFitWidth =
          containerW >= 768
            ? Math.min(usableWidth, DESKTOP_FIT_MAX_WIDTH)
            : usableWidth;

        const fitBaseScale =
          baseViewport.width > 0 ? targetFitWidth / baseViewport.width : 1;
        const effectiveScale = fitBaseScale * (zoomPercent / 100);
        const dpr = Math.min(3, Math.max(2, window.devicePixelRatio || 1));

        const metrics = await renderPdfPageToCanvas(
          proxy,
          safePage,
          offscreenCanvas,
          effectiveScale,
          {
            intent: 'display',
            devicePixelRatio: dpr,
            maxPixelDimension: 4800,
            maxTotalPixels: 20_000_000,
            background: '#ffffff',
          },
        );

        if (cancelled || renderSeqRef.current !== mySeq) return;

        const targetCanvas = canvasRef.current;
        if (targetCanvas) {
          targetCanvas.width = metrics.width;
          targetCanvas.height = metrics.height;
          targetCanvas.style.width = `${Math.round(metrics.cssWidth)}px`;
          targetCanvas.style.height = `${Math.round(metrics.cssHeight)}px`;

          const ctx = targetCanvas.getContext('2d');
          if (ctx) {
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(offscreenCanvas, 0, 0);
            setHasRenderedPage(true);
          }
        }
      } catch (error) {
        if (cancelled || renderSeqRef.current !== mySeq) return;
        console.error('Error rendering PDF page:', error);
        setRenderError('No se pudo mostrar esta página del PDF.');
      } finally {
        offscreenCanvas.width = 0;
        offscreenCanvas.height = 0;
        if (!cancelled && renderSeqRef.current === mySeq) {
          setIsRenderingPage(false);
        }
      }
    };

    renderQueueRef.current = renderQueueRef.current
      .catch(() => undefined)
      .then(runRender);

    return () => {
      cancelled = true;
    };
  }, [isOpen, pdfReadyVersion, currentPage, zoomPercent, isFitMode, stageWidth]);

  const handlePrevPage = useCallback(() => {
    setCurrentPage((prev) => Math.max(1, prev - 1));
  }, []);

  const handleNextPage = useCallback(() => {
    setCurrentPage((prev) => Math.min(totalPages, prev + 1));
  }, [totalPages]);

  const handleZoomOut = useCallback(() => {
    setIsFitMode(false);
    setZoomPercent((prev) => clampZoom(prev - ZOOM_STEP));
  }, []);

  const handleZoomIn = useCallback(() => {
    setIsFitMode(false);
    setZoomPercent((prev) => clampZoom(prev + ZOOM_STEP));
  }, []);

  const handleResetFit = useCallback(() => {
    setIsFitMode(true);
    setZoomPercent(100);
  }, []);

  // Keyboard shortcuts: Escape to close, Left/Right pagination, +/-/0 zoom
  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        handleRequestClose();
        return;
      }

      const activeTag = window.document.activeElement?.tagName.toLowerCase();
      if (activeTag === 'input' || activeTag === 'textarea' || activeTag === 'select') {
        return;
      }

      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        handlePrevPage();
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        handleNextPage();
      } else if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        handleZoomIn();
      } else if (event.key === '-' || event.key === '_') {
        event.preventDefault();
        handleZoomOut();
      } else if (event.key === '0') {
        event.preventDefault();
        handleResetFit();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    isOpen,
    handleRequestClose,
    handlePrevPage,
    handleNextPage,
    handleZoomIn,
    handleZoomOut,
    handleResetFit,
  ]);

  if (!pdfDoc) {
    return null;
  }

  const fallbackBase = pdfDoc.source === 'word' ? 'Documento_Word' : 'Deber_Academico';
  const resolvedFilename = ensureExtension(filenameInput, '.pdf', fallbackBase);

  const handleDownload = () => {
    downloadBlob(pdfDoc.blob, resolvedFilename);
    toast.success('PDF descargado correctamente', {
      description: `${resolvedFilename} · ${formatBytes(pdfDoc.sizeBytes)}`,
    });
  };

  const handlePrint = async () => {
    if (isPrinting) return;
    setIsPrinting(true);
    try {
      await printPdfDocument(pdfDoc.bytes, resolvedFilename);
    } catch (error) {
      console.error('Print error:', error);
      toast.error('No se pudo preparar la impresión', {
        description: 'Puedes usar "Abrir PDF" para imprimir desde el visor nativo.',
      });
    } finally {
      setIsPrinting(false);
    }
  };

  const handleOpenNativePdf = () => {
    const opened = openPdfBlobForMobilePrint(pdfDoc.blob);
    if (!opened) {
      toast.warning('Ventana emergente bloqueada', {
        description: 'Permite abrir pestañas nuevas o usa "Descargar PDF".',
      });
    }
  };

  return (
    <div
      ref={modalRootRef}
      data-folio-chrome="true"
      className="fixed inset-0 z-50 flex items-center justify-center sm:p-4 md:p-6"
      role="dialog"
      aria-modal="true"
      aria-labelledby="folio-pdf-preview-title"
    >
      {/* Backdrop */}
      <div
        ref={backdropRef}
        onClick={handleRequestClose}
        className="fixed inset-0 bg-[#0A0B0E]/85 backdrop-blur-sm"
      />

      {/* Modal Container */}
      <div
        ref={dialogRef}
        className="relative z-10 flex h-dvh w-full flex-col overflow-hidden bg-[#13151B] sm:h-[92dvh] sm:max-w-5xl sm:rounded-2xl sm:border sm:border-white/[0.10] sm:shadow-[0_24px_64px_rgba(10,11,14,0.72)]"
      >
        {/* Top Header: Editable Filename + Real Byte Size + Close */}
        <div className="safe-top flex items-center gap-2.5 border-b border-white/[0.08] bg-[#13151B] px-3 py-2.5 sm:px-5 sm:py-3">
          <div className="hidden h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-white/[0.08] bg-[#1A1D26] text-[#818CF8] sm:flex">
            <FileText className="h-4.5 w-4.5" aria-hidden="true" />
          </div>

          <div className="min-w-0 flex-1">
            <label
              id="folio-pdf-preview-title"
              htmlFor="folio-preview-filename"
              className="sr-only"
            >
              Nombre del archivo PDF
            </label>
            <div className="flex items-center gap-2">
              <div className="relative flex min-w-0 flex-1 items-center sm:max-w-md">
                <input
                  id="folio-preview-filename"
                  type="text"
                  value={filenameInput}
                  onChange={(e) => setFilenameInput(e.target.value)}
                  onBlur={() => setFilenameInput(resolvedFilename)}
                  placeholder={`${fallbackBase}.pdf`}
                  spellCheck={false}
                  enterKeyHint="done"
                  className="min-h-[44px] w-full truncate rounded-[10px] border border-white/[0.08] bg-[#1A1D26] py-2 pr-9 pl-3 text-[16px] font-medium text-[#F3F4F6] placeholder:text-[#6B7280] focus:border-[#6366F1] focus:outline-none sm:min-h-[38px] sm:py-1.5 sm:text-sm"
                />
                <Pencil
                  className="pointer-events-none absolute right-3 h-3.5 w-3.5 text-[#6B7280]"
                  aria-hidden="true"
                />
              </div>

              <span
                title="Peso real del PDF generado"
                className="font-mono-meta shrink-0 rounded-full border border-white/[0.08] bg-[#1A1D26] px-3 py-1 text-[13.5px] font-semibold text-[#F3F4F6] sm:text-[14px]"
              >
                {formatBytes(pdfDoc.sizeBytes)}
              </span>
            </div>
          </div>

          <button
            type="button"
            onClick={handleRequestClose}
            aria-label="Cerrar vista previa"
            className="folio-interactive inline-flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded-[10px] text-[#9CA3AF]"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        {/* Viewer Controls Bar: Pagination + Zoom */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] bg-[#13151B]/95 px-3 py-2 sm:px-5">
          {/* Pagination */}
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handlePrevPage}
              disabled={currentPage <= 1 || isLoadingDoc}
              aria-label="Página anterior"
              className="folio-interactive inline-flex h-[44px] min-w-[44px] items-center justify-center gap-1 rounded-[10px] px-2.5 text-sm font-medium text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <ChevronLeft className="h-4.5 w-4.5" aria-hidden="true" />
              <span className="hidden sm:inline">Anterior</span>
            </button>

            <span className="font-mono-meta min-w-[88px] text-center text-[13.5px] font-semibold text-[#F3F4F6] sm:min-w-[100px] sm:text-[14px]">
              Pág. {currentPage} / {totalPages}
            </span>

            <button
              type="button"
              onClick={handleNextPage}
              disabled={currentPage >= totalPages || isLoadingDoc}
              aria-label="Página siguiente"
              className="folio-interactive inline-flex h-[44px] min-w-[44px] items-center justify-center gap-1 rounded-[10px] px-2.5 text-sm font-medium text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <span className="hidden sm:inline">Siguiente</span>
              <ChevronRight className="h-4.5 w-4.5" aria-hidden="true" />
            </button>
          </div>

          {/* Zoom Controls */}
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={handleZoomOut}
              disabled={zoomPercent <= MIN_ZOOM || isLoadingDoc}
              aria-label="Alejar"
              className="folio-interactive inline-flex h-[44px] w-[44px] items-center justify-center rounded-[10px] text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Minus className="h-4 w-4" aria-hidden="true" />
            </button>

            <span className="font-mono-meta min-w-[54px] text-center text-[13.5px] font-semibold text-[#F3F4F6] sm:text-[14px]">
              {zoomPercent}%
            </span>

            <button
              type="button"
              onClick={handleZoomIn}
              disabled={zoomPercent >= MAX_ZOOM || isLoadingDoc}
              aria-label="Acercar"
              className="folio-interactive inline-flex h-[44px] w-[44px] items-center justify-center rounded-[10px] text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={handleResetFit}
              disabled={isLoadingDoc}
              aria-label="Ajustar al ancho"
              className={`folio-pressable inline-flex h-[44px] items-center justify-center gap-1.5 rounded-[10px] border px-3 text-[13.5px] font-semibold disabled:cursor-not-allowed disabled:opacity-40 sm:text-[14px] ${
                isFitMode && zoomPercent === 100
                  ? 'border-[#6366F1]/40 bg-[rgba(99,102,241,0.14)] text-[#F3F4F6]'
                  : 'border-white/[0.08] bg-[#1A1D26] text-[#B0B8C9]'
              }`}
            >
              <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Ajustar</span>
            </button>
          </div>
        </div>

        {/* Document Stage (#0E1016) */}
        <div
          ref={stageRef}
          className="scroll-contain relative flex flex-1 overflow-auto bg-[#0E1016] p-3 sm:p-7"
        >
          {renderError ? (
            <div className="m-auto max-w-sm rounded-2xl border border-white/[0.08] bg-[#13151B] p-6 text-center">
              <p className="text-sm font-medium text-[#F3F4F6]">{renderError}</p>
              <p className="mt-1.5 text-xs text-[#9CA3AF]">
                Aún puedes descargar el archivo o abrirlo directamente en tu navegador.
              </p>
            </div>
          ) : (
            <div className="relative m-auto inline-flex items-center justify-center">
              <div
                className={`relative overflow-hidden rounded-[4px] border border-white/[0.10] shadow-[0_18px_48px_rgba(10,11,14,0.65)] ${
                  hasRenderedPage
                    ? 'bg-white'
                    : 'min-h-[360px] min-w-[260px] bg-[#13151B]'
                }`}
              >
                <canvas
                  ref={canvasRef}
                  aria-label={`Vista previa de la página ${currentPage} de ${totalPages}`}
                  className={hasRenderedPage ? 'block' : 'block opacity-0'}
                />

                {(isLoadingDoc || isRenderingPage || !hasRenderedPage) && (
                  <div
                    aria-live="polite"
                    className={`pointer-events-none absolute inset-0 flex items-center justify-center ${
                      !hasRenderedPage ? 'bg-[#13151B]' : 'bg-[#0E1016]/20'
                    }`}
                  >
                    <div className="inline-flex items-center gap-2 rounded-full border border-white/[0.10] bg-[#13151B]/95 px-3.5 py-2 text-xs font-medium text-[#F3F4F6] shadow-[0_8px_24px_rgba(10,11,14,0.5)]">
                      <Loader2
                        className="h-3.5 w-3.5 animate-spin text-[#818CF8]"
                        aria-hidden="true"
                      />
                      <span>
                        {!hasRenderedPage ? 'Cargando PDF…' : 'Actualizando nitidez…'}
                      </span>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Footer Action Bar */}
        <div className="safe-bottom-bar flex flex-col gap-2 border-t border-white/[0.08] bg-[#13151B] px-3 pt-3 sm:flex-row sm:items-center sm:justify-between sm:px-5 sm:pb-3.5">
          <div className="grid grid-cols-2 gap-2 sm:flex sm:items-center">
            <button
              type="button"
              onClick={handlePrint}
              disabled={isPrinting}
              className="folio-interactive inline-flex min-h-[44px] items-center justify-center gap-2 rounded-[10px] px-4 text-[14.5px] font-semibold text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-55"
            >
              {isPrinting ? (
                <Loader2 className="h-4 w-4 animate-spin text-[#818CF8]" aria-hidden="true" />
              ) : (
                <Printer className="h-4 w-4 text-[#B0B8C9]" aria-hidden="true" />
              )}
              <span>{isPrinting ? 'Preparando…' : 'Imprimir'}</span>
            </button>

            <button
              type="button"
              onClick={handleOpenNativePdf}
              className="folio-interactive inline-flex min-h-[44px] items-center justify-center gap-2 rounded-[10px] px-4 text-[14.5px] font-semibold text-[#F3F4F6]"
              title="Abrir en el visor PDF nativo del dispositivo"
            >
              <ExternalLink className="h-4 w-4 text-[#B0B8C9]" aria-hidden="true" />
              <span>Abrir PDF</span>
            </button>
          </div>

          <button
            type="button"
            onClick={handleDownload}
            className="folio-accent-btn inline-flex min-h-[46px] items-center justify-center gap-2 rounded-[10px] px-5 text-[14.5px] font-semibold shadow-[0_1px_2px_rgba(10,11,14,0.36)] sm:min-h-[44px]"
          >
            <Download className="h-4 w-4" aria-hidden="true" />
            <span>Descargar PDF</span>
          </button>
        </div>
      </div>
    </div>
  );
}
