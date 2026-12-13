import { useGSAP } from '@gsap/react';
import gsap from 'gsap';
import {
  AlertCircle,
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  FileSearch,
  FileText,
  Image as ImageIcon,
  Loader2,
  RefreshCw,
  ScanLine,
  Trash2,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from 'react';
import { toast } from 'sonner';
import {
  downloadBlob,
  ensureExtension,
  formatBytes,
  stripExtension,
} from '../lib/format';
import {
  analyzePdfForWord,
  convertPdfToEditableDocx,
  convertPdfToImageDocx,
  type PdfToWordMode,
  type PdfWordAnalysis,
} from '../lib/pdfToDocx';
import {
  destroyPdfDocument,
  loadPdfDocument,
  renderPdfPageToCanvas,
  type PDFDocumentProxy,
} from '../lib/pdfWorker';
import type { PdfToWordModuleProps } from '../types/app';
import { DropZone } from './DropZone';

gsap.registerPlugin(useGSAP);

const PDF_ACCEPT = '.pdf,application/pdf';
const PDF_ALLOWED_EXTENSIONS = ['.pdf'];
const PREVIEW_MAX_DIMENSION = 2400;
const PREVIEW_MAX_PIXELS = 6_000_000;

interface ProgressState {
  current: number;
  total: number;
  phase: 'analyzing' | 'converting';
}

export function PdfToWordModule(_props: PdfToWordModuleProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement>(null);
  const stageBoxRef = useRef<HTMLDivElement>(null);

  const pdfDocRef = useRef<PDFDocumentProxy | null>(null);
  const loadGenRef = useRef(0);
  const renderSeqRef = useRef(0);

  const [loadedFile, setLoadedFile] = useState<File | null>(null);
  const [pdfVersion, setPdfVersion] = useState(0);
  const [outputName, setOutputName] = useState('');

  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [analysis, setAnalysis] = useState<PdfWordAnalysis | null>(null);
  const [conversionMode, setConversionMode] =
    useState<PdfToWordMode>('editable-text');

  const [currentPage, setCurrentPage] = useState(1);
  const [stageWidth, setStageWidth] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(() =>
    typeof window !== 'undefined' ? window.innerHeight : 800,
  );
  const [isRenderingPage, setIsRenderingPage] = useState(false);
  const [hasRenderedFirstPage, setHasRenderedFirstPage] = useState(false);

  const [isConverting, setIsConverting] = useState(false);
  const [progress, setProgress] = useState<ProgressState | null>(null);

  const filenameInputId = useId();

  const resolvedDocxName = useMemo(
    () =>
      ensureExtension(
        outputName,
        '.docx',
        loadedFile ? stripExtension(loadedFile.name) : 'Documento',
      ),
    [outputName, loadedFile],
  );

  const releaseActivePdf = useCallback(async () => {
    const active = pdfDocRef.current;
    pdfDocRef.current = null;
    if (active) {
      try {
        await destroyPdfDocument(active);
      } catch {
        // Ignore teardown races if worker was already closed.
      }
    }
  }, []);

  // Ensure PDF.js worker and document proxy are always released on unmount.
  useEffect(() => {
    return () => {
      loadGenRef.current += 1;
      void releaseActivePdf();
    };
  }, [releaseActivePdf]);

  // Subtle entrance when switching between empty dropzone and loaded workspace.
  useGSAP(
    () => {
      const mm = gsap.matchMedia();
      mm.add('(prefers-reduced-motion: no-preference)', () => {
        const targets = containerRef.current?.querySelectorAll(
          '[data-pdftoword-animate]',
        );
        if (!targets || targets.length === 0) return;

        gsap.fromTo(
          targets,
          { opacity: 0, y: 8 },
          {
            opacity: 1,
            y: 0,
            duration: 0.22,
            stagger: 0.04,
            ease: 'power3.out',
            clearProps: 'transform,opacity',
          },
        );
      });
      return () => mm.revert();
    },
    { scope: containerRef, dependencies: [Boolean(loadedFile)] },
  );

  // Subtle entrance for scanned-PDF alert callout when detected.
  useGSAP(
    () => {
      if (!analysis?.isLikelyScanned) return;
      const mm = gsap.matchMedia();
      mm.add('(prefers-reduced-motion: no-preference)', () => {
        const callout = containerRef.current?.querySelector(
          '[data-scanned-callout]',
        );
        if (!callout) return;

        gsap.fromTo(
          callout,
          { opacity: 0, y: 6, scale: 0.99 },
          {
            opacity: 1,
            y: 0,
            scale: 1,
            duration: 0.24,
            ease: 'power3.out',
            clearProps: 'transform,opacity',
          },
        );
      });
      return () => mm.revert();
    },
    { scope: containerRef, dependencies: [analysis?.isLikelyScanned, pdfVersion] },
  );

  // Measure preview stage width (ignoring hidden tab 0px measurements).
  useEffect(() => {
    const stageEl = stageBoxRef.current;
    if (!stageEl || !loadedFile) return;

    const updateWidth = (width: number) => {
      if (width > 0) {
        setStageWidth(width);
      }
    };

    updateWidth(stageEl.clientWidth);

    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      updateWidth(entry.contentRect.width);
    });
    observer.observe(stageEl);

    return () => observer.disconnect();
  }, [loadedFile]);

  // Track viewport height changes so portrait/landscape PDF preview always fits cleanly.
  useEffect(() => {
    if (!loadedFile) return;
    const handleResize = () => {
      if (window.innerHeight > 0) {
        setViewportHeight(window.innerHeight);
      }
    };
    handleResize();
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [loadedFile]);

  // Render active preview page via detached offscreen canvas so rapid page navigation
  // never collides on the visible canvas or flashes blank frames.
  useEffect(() => {
    const pdf = pdfDocRef.current;
    const visibleCanvas = previewCanvasRef.current;
    if (!pdf || !visibleCanvas || !loadedFile || loadError) return;

    const safePage = Math.min(Math.max(1, currentPage), pdf.numPages);
    const seq = ++renderSeqRef.current;
    let cancelled = false;

    setIsRenderingPage(true);

    const renderPage = async () => {
      const offscreen = document.createElement('canvas');
      try {
        const page = await pdf.getPage(safePage);
        const baseViewport = page.getViewport({ scale: 1 });
        page.cleanup();

        if (cancelled || seq !== renderSeqRef.current) return;

        // Constrain by BOTH available width and comfortable stage height so the
        // white paper sheet always matches the exact PDF page aspect ratio with zero letterboxing.
        const maxCssWidth = Math.max(
          220,
          Math.min(640, (stageWidth > 0 ? stageWidth : 520) - 32),
        );
        const maxCssHeight = Math.max(
          280,
          Math.min(540, Math.round(viewportHeight * 0.56)),
        );
        const fitScale = Math.min(
          1.6,
          maxCssWidth / Math.max(1, baseViewport.width),
          maxCssHeight / Math.max(1, baseViewport.height),
        );
        const safeScale = Math.max(0.25, fitScale);
        const dpr = Math.min(2.5, Math.max(2, window.devicePixelRatio || 1));

        const metrics = await renderPdfPageToCanvas(
          pdf,
          safePage,
          offscreen,
          safeScale,
          {
            intent: 'display',
            devicePixelRatio: dpr,
            maxPixelDimension: PREVIEW_MAX_DIMENSION,
            maxTotalPixels: PREVIEW_MAX_PIXELS,
            background: '#ffffff',
          },
        );

        if (cancelled || seq !== renderSeqRef.current) return;

        const cssW = Math.max(1, Math.round(metrics.cssWidth));
        const cssH = Math.max(1, Math.round(metrics.cssHeight));
        visibleCanvas.width = metrics.width;
        visibleCanvas.height = metrics.height;
        visibleCanvas.style.width = `${cssW}px`;
        visibleCanvas.style.height = 'auto';
        visibleCanvas.style.aspectRatio = `${cssW} / ${cssH}`;

        const ctx = visibleCanvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(offscreen, 0, 0);
        }

        setHasRenderedFirstPage(true);
      } catch (error: unknown) {
        if (!cancelled && seq === renderSeqRef.current) {
          console.error('Error al renderizar página de vista previa PDF:', error);
        }
      } finally {
        offscreen.width = 0;
        offscreen.height = 0;
        if (!cancelled && seq === renderSeqRef.current) {
          setIsRenderingPage(false);
        }
      }
    };

    void renderPage();

    return () => {
      cancelled = true;
    };
  }, [currentPage, pdfVersion, stageWidth, viewportHeight, loadedFile, loadError]);

  const handleLoadFiles = useCallback(
    async (files: File[]) => {
      const file = files[0];
      if (!file) return;

      const generation = ++loadGenRef.current;
      await releaseActivePdf();

      setLoadedFile(file);
      setOutputName(stripExtension(file.name) || 'Documento');
      setAnalysis(null);
      setLoadError(null);
      setCurrentPage(1);
      setHasRenderedFirstPage(false);
      setIsAnalyzing(true);
      setProgress({ current: 0, total: 1, phase: 'analyzing' });

      let openedPdf: PDFDocumentProxy | null = null;

      try {
        const buffer = await file.arrayBuffer();
        if (buffer.byteLength === 0) {
          throw new Error('El archivo PDF está vacío.');
        }

        openedPdf = await loadPdfDocument(new Uint8Array(buffer));

        // Guard against stale async load if another file was selected or cleared.
        if (generation !== loadGenRef.current) {
          await destroyPdfDocument(openedPdf);
          return;
        }

        pdfDocRef.current = openedPdf;
        setPdfVersion((prev) => prev + 1);

        const result = await analyzePdfForWord(openedPdf, (current, total) => {
          if (generation !== loadGenRef.current) return;
          setProgress({ current, total, phase: 'analyzing' });
        });

        if (generation !== loadGenRef.current) return;

        setAnalysis(result);
        setConversionMode(
          result.isLikelyScanned ? 'page-images' : 'editable-text',
        );
        setIsAnalyzing(false);
        setProgress(null);
      } catch (error: unknown) {
        if (openedPdf && pdfDocRef.current !== openedPdf) {
          void destroyPdfDocument(openedPdf).catch(() => {});
        }
        if (generation !== loadGenRef.current) return;

        console.error('Error al cargar o analizar el PDF:', error);
        await releaseActivePdf();
        setIsAnalyzing(false);
        setProgress(null);
        setLoadError(
          'No se pudo abrir este PDF. Asegúrate de que no esté dañado ni protegido con contraseña.',
        );
      }
    },
    [releaseActivePdf],
  );

  const handleReplaceInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    if (!file.name.toLowerCase().endsWith('.pdf')) {
      toast.error('Formato no compatible', {
        description: 'Selecciona un documento con extensión .pdf.',
      });
      return;
    }

    void handleLoadFiles([file]);
  };

  const handleClearDocument = () => {
    loadGenRef.current += 1;
    renderSeqRef.current += 1;
    void releaseActivePdf();

    if (previewCanvasRef.current) {
      previewCanvasRef.current.width = 0;
      previewCanvasRef.current.height = 0;
    }

    setLoadedFile(null);
    setOutputName('');
    setAnalysis(null);
    setLoadError(null);
    setIsAnalyzing(false);
    setIsConverting(false);
    setProgress(null);
    setCurrentPage(1);
    setHasRenderedFirstPage(false);
    setConversionMode('editable-text');
  };

  const handleConvertAndDownload = async (modeOverride?: PdfToWordMode) => {
    const pdf = pdfDocRef.current;
    if (!pdf || !analysis || isConverting || isAnalyzing || loadError) return;

    const activeMode = modeOverride ?? conversionMode;
    if (modeOverride && modeOverride !== conversionMode) {
      setConversionMode(modeOverride);
    }

    setIsConverting(true);
    setProgress({
      current: 0,
      total: analysis.pageCount,
      phase: 'converting',
    });

    try {
      const result =
        activeMode === 'editable-text'
          ? await convertPdfToEditableDocx(
              analysis,
              resolvedDocxName,
              (current, total) => {
                setProgress({ current, total, phase: 'converting' });
              },
            )
          : await convertPdfToImageDocx(
              pdf,
              resolvedDocxName,
              (current, total) => {
                setProgress({ current, total, phase: 'converting' });
              },
            );

      downloadBlob(result.blob, resolvedDocxName);
      toast.success('Documento Word generado', {
        description: `${resolvedDocxName} · ${formatBytes(result.sizeBytes)}`,
      });
    } catch (error: unknown) {
      console.error('Error al convertir PDF a Word:', error);
      toast.error('No se pudo generar el archivo Word', {
        description:
          error instanceof Error
            ? error.message
            : 'Ocurrió un problema durante la conversión local.',
      });
    } finally {
      setIsConverting(false);
      setProgress(null);
    }
  };

  const totalPages = analysis?.pageCount ?? pdfDocRef.current?.numPages ?? 0;
  const canGoPrev = currentPage > 1 && !isConverting;
  const canGoNext = currentPage < totalPages && !isConverting;
  const canConvert =
    Boolean(analysis) &&
    Boolean(pdfDocRef.current) &&
    !isAnalyzing &&
    !isConverting &&
    !loadError;

  const progressPercent =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.current / progress.total) * 100))
      : 0;

  const progressLabel =
    progress?.phase === 'analyzing'
      ? `Analizando texto (pág. ${Math.min(progress.current + 1, progress.total)} de ${progress.total})…`
      : conversionMode === 'page-images'
        ? `Renderizando página ${Math.min((progress?.current ?? 0) + 1, Math.max(1, progress?.total ?? 1))} de ${Math.max(1, progress?.total ?? 1)}…`
        : 'Construyendo documento Word (.docx)…';

  return (
    <div
      ref={containerRef}
      className={`w-full min-w-0 ${loadedFile ? 'pb-28 md:pb-4' : ''}`}
    >
      <input
        ref={replaceInputRef}
        type="file"
        accept={PDF_ACCEPT}
        onChange={handleReplaceInputChange}
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
      />

      <header className="mb-4">
        <h1 className="text-[22px] font-bold tracking-[-0.02em] text-[#F3F4F6] sm:text-2xl">
          PDF a Word
        </h1>
        <p className="mt-0.5 text-[15px] text-[#B0B8C9]">
          Extrae texto editable o páginas nítidas en .docx.
        </p>
      </header>

      {!loadedFile ? (
        <div data-pdftoword-animate className="space-y-4">
          <DropZone
            accept={PDF_ACCEPT}
            allowedExtensions={PDF_ALLOWED_EXTENSIONS}
            multiple={false}
            title="Sube o arrastra tu archivo PDF"
            subtitle="Detecta automáticamente texto o páginas escaneadas"
            hint="PDF · Conversión 100% local"
            buttonLabel="Elegir PDF"
            onFilesSelected={(files) => {
              void handleLoadFiles(files);
            }}
          />

          <div className="flex flex-wrap items-center justify-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.08] bg-[#13151B] px-3 py-1.5 text-[13px] font-medium text-[#B0B8C9]">
              <FileText className="h-3.5 w-3.5 shrink-0 text-[#818CF8]" aria-hidden="true" />
              <span>Texto editable</span>
            </span>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.08] bg-[#13151B] px-3 py-1.5 text-[13px] font-medium text-[#B0B8C9]">
              <ScanLine className="h-3.5 w-3.5 shrink-0 text-[#FBBF24]" aria-hidden="true" />
              <span>Detección de escaneos</span>
            </span>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {/* Document Summary Header Bar */}
          <section
            data-pdftoword-animate
            aria-label="Documento PDF cargado"
            className="folio-panel flex flex-col gap-3 rounded-[14px] p-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-4"
          >
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] border border-[#6366F1]/25 bg-[#6366F1]/14 text-[#818CF8]">
                <FileSearch className="h-5 w-5" aria-hidden="true" />
              </div>

              <div className="min-w-0 flex-1">
                <h2
                  className="truncate text-sm font-semibold text-[#F3F4F6] sm:text-[15px]"
                  title={loadedFile.name}
                >
                  {loadedFile.name}
                </h2>
                <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-[#9CA3AF] tabular-nums">
                  <span>{formatBytes(loadedFile.size)}</span>
                  {totalPages > 0 ? (
                    <>
                      <span aria-hidden="true" className="text-white/20">
                        ·
                      </span>
                      <span>
                        {totalPages} {totalPages === 1 ? 'página' : 'páginas'}
                      </span>
                    </>
                  ) : null}
                  {analysis ? (
                    <>
                      <span aria-hidden="true" className="text-white/20">
                        ·
                      </span>
                      {analysis.isLikelyScanned ? (
                        <span className="inline-flex items-center gap-1 rounded-full border border-[#FBBF24]/30 bg-[#FBBF24]/12 px-2 py-0.5 text-[11px] font-medium text-[#FDE68A]">
                          <ScanLine className="h-3 w-3" aria-hidden="true" />
                          Escaneado
                        </span>
                      ) : (
                        <span className="text-[#34D399]">
                          {analysis.wordCount.toLocaleString('es-ES')} palabras
                        </span>
                      )}
                    </>
                  ) : isAnalyzing ? (
                    <>
                      <span aria-hidden="true" className="text-white/20">
                        ·
                      </span>
                      <span className="inline-flex items-center gap-1.5 text-[#818CF8]">
                        <Loader2
                          className="h-3 w-3 animate-spin"
                          aria-hidden="true"
                        />
                        Inspeccionando texto…
                      </span>
                    </>
                  ) : null}
                </div>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                disabled={isConverting}
                onClick={() => replaceInputRef.current?.click()}
                className="folio-interactive inline-flex min-h-[44px] flex-1 items-center justify-center gap-2 rounded-[10px] px-3.5 text-sm font-medium text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-50 sm:flex-none"
              >
                <RefreshCw className="h-4 w-4 text-[#9CA3AF]" aria-hidden="true" />
                <span>Cambiar</span>
              </button>

              <button
                type="button"
                disabled={isConverting}
                onClick={handleClearDocument}
                aria-label="Quitar documento PDF"
                className="folio-interactive inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-[10px] px-3 text-sm font-medium text-[#9CA3AF] hover:text-[#F87171] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Trash2 className="h-4 w-4" aria-hidden="true" />
                <span className="hidden sm:inline">Quitar</span>
              </button>
            </div>
          </section>

          {/* Mandatory Smart Scanned-PDF Callout Card */}
          {analysis?.isLikelyScanned ? (
            <section
              data-scanned-callout
              role="status"
              aria-live="polite"
              className="flex flex-col gap-3.5 rounded-[14px] border border-[#FBBF24]/30 bg-[#FBBF24]/[0.07] p-4 sm:flex-row sm:items-center sm:justify-between sm:px-5"
            >
              <div className="flex min-w-0 items-start gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] border border-[#FBBF24]/30 bg-[#FBBF24]/15 text-[#FBBF24]">
                  <ScanLine className="h-5 w-5" aria-hidden="true" />
                </div>
                <div className="min-w-0 space-y-0.5">
                  <h3 className="text-[15px] font-bold text-[#FEF3C7]">
                    PDF escaneado detectado
                  </h3>
                  <p className="text-pretty text-[13.5px] leading-snug text-[#FDE68A]/90">
                    Solo contiene imágenes sin texto seleccionable. Conviértelo como páginas de alta nitidez en Word.
                  </p>
                </div>
              </div>

              <button
                type="button"
                disabled={!canConvert}
                onClick={() => {
                  void handleConvertAndDownload('page-images');
                }}
                className="folio-pressable inline-flex min-h-[44px] shrink-0 items-center justify-center gap-2 rounded-[10px] border border-[#FBBF24]/40 bg-[#FBBF24]/20 px-4 text-sm font-medium text-[#FEF3C7] hover:bg-[#FBBF24]/30 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isConverting ? (
                  <Loader2
                    className="h-4 w-4 animate-spin"
                    aria-hidden="true"
                  />
                ) : (
                  <ImageIcon className="h-4 w-4" aria-hidden="true" />
                )}
                <span>Convertir como imágenes</span>
              </button>
            </section>
          ) : null}

          {/* Main Workspace Grid */}
          {loadError ? (
            <div className="folio-panel flex min-h-[300px] flex-col items-center justify-center gap-4 rounded-[14px] px-6 py-10 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-[#F87171]/30 bg-[#F87171]/12 text-[#F87171]">
                <AlertCircle className="h-6 w-6" aria-hidden="true" />
              </div>
              <div className="max-w-md space-y-1.5">
                <p className="text-sm font-semibold text-[#F3F4F6]">
                  No se pudo abrir el PDF
                </p>
                <p className="text-xs leading-relaxed text-[#9CA3AF]">
                  {loadError}
                </p>
              </div>
              <button
                type="button"
                onClick={() => replaceInputRef.current?.click()}
                className="folio-accent-btn inline-flex min-h-[44px] items-center justify-center gap-2 rounded-[10px] px-4 text-sm font-medium"
              >
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
                <span>Elegir otro archivo PDF</span>
              </button>
            </div>
          ) : (
            <div className="grid min-w-0 grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
              {/* Left Column: Interactive PDF Preview Stage + Extracted Text Summary */}
              <div
                data-pdftoword-animate
                className="min-w-0 space-y-4"
              >
                {/* Visual PDF Preview Stage */}
                <section
                  aria-label="Vista previa rápida del PDF"
                  className="folio-panel overflow-hidden rounded-[14px]"
                >
                  <div className="flex items-center justify-between gap-2 border-b border-white/[0.08] bg-[#13151B] px-3.5 py-2.5 sm:px-4">
                    <span className="text-xs font-medium text-[#F3F4F6] sm:text-sm">
                      Vista previa del PDF
                    </span>

                    {/* Page Navigation Controls */}
                    <div
                      className="flex items-center gap-1.5"
                      role="group"
                      aria-label="Navegación de páginas del PDF"
                    >
                      <button
                        type="button"
                        disabled={!canGoPrev}
                        onClick={() =>
                          setCurrentPage((prev) => Math.max(1, prev - 1))
                        }
                        aria-label="Página anterior"
                        className="folio-interactive inline-flex h-11 w-11 items-center justify-center rounded-[10px] text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-40 sm:h-9 sm:w-9"
                      >
                        <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                      </button>

                      <span className="font-mono-meta min-w-[82px] text-center text-xs text-[#F3F4F6] tabular-nums">
                        {totalPages > 0
                          ? `Pág. ${currentPage} / ${totalPages}`
                          : 'Cargando…'}
                      </span>

                      <button
                        type="button"
                        disabled={!canGoNext}
                        onClick={() =>
                          setCurrentPage((prev) =>
                            Math.min(totalPages, prev + 1),
                          )
                        }
                        aria-label="Página siguiente"
                        className="folio-interactive inline-flex h-11 w-11 items-center justify-center rounded-[10px] text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-40 sm:h-9 sm:w-9"
                      >
                        <ChevronRight className="h-4 w-4" aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  {/* #0E1016 Document Stage */}
                  <div
                    ref={stageBoxRef}
                    className="relative flex min-h-[300px] items-center justify-center overflow-hidden bg-[#0E1016] p-4 sm:min-h-[380px] sm:p-6"
                  >
                    {!hasRenderedFirstPage ? (
                      <div
                        className="flex w-full max-w-[360px] flex-col items-center gap-3"
                        role="status"
                        aria-live="polite"
                      >
                        <div className="aspect-[1/1.414] w-full animate-pulse rounded-[6px] border border-white/[0.10] bg-[#1A1D26] p-6">
                          <div className="h-3.5 w-1/2 rounded bg-white/[0.10]" />
                          <div className="mt-5 space-y-2.5">
                            <div className="h-2.5 w-full rounded bg-white/[0.06]" />
                            <div className="h-2.5 w-10/12 rounded bg-white/[0.06]" />
                            <div className="h-2.5 w-4/5 rounded bg-white/[0.06]" />
                          </div>
                        </div>
                        <span className="flex items-center gap-1.5 text-xs text-[#9CA3AF]">
                          <Loader2
                            className="h-3.5 w-3.5 animate-spin text-[#818CF8]"
                            aria-hidden="true"
                          />
                          Renderizando vista previa…
                        </span>
                      </div>
                    ) : null}

                    <div
                      className={`relative max-w-full ${
                        hasRenderedFirstPage ? 'flex justify-center' : 'hidden'
                      }`}
                    >
                      <canvas
                        ref={previewCanvasRef}
                        aria-label={`Vista previa de la página ${currentPage} de ${totalPages}`}
                        className="block max-w-full rounded-[3px] border border-white/[0.10] bg-white"
                        style={{
                          boxShadow:
                            '0 18px 40px -16px rgba(6, 7, 10, 0.65), 0 4px 12px rgba(6, 7, 10, 0.35)',
                          opacity: isRenderingPage ? 0.82 : 1,
                          transition: 'opacity 140ms ease',
                        }}
                      />
                    </div>
                  </div>
                </section>

                {/* Extracted Text Summary Card */}
                <section
                  aria-label="Resumen del texto extraído"
                  className="folio-panel rounded-[14px] p-4 sm:p-5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold text-[#F3F4F6]">
                      Resumen del texto extraído
                    </h3>

                    {analysis ? (
                      <div className="font-mono-meta flex flex-wrap items-center gap-2 text-[11px] text-[#9CA3AF] tabular-nums">
                        <span className="rounded-md border border-white/[0.08] bg-[#1A1D26] px-2 py-0.5">
                          {analysis.wordCount.toLocaleString('es-ES')} palabras
                        </span>
                        <span className="rounded-md border border-white/[0.08] bg-[#1A1D26] px-2 py-0.5">
                          {analysis.meaningfulCharCount.toLocaleString('es-ES')}{' '}
                          caracteres
                        </span>
                      </div>
                    ) : null}
                  </div>

                  {isAnalyzing ? (
                    <div className="mt-3 space-y-2">
                      <div className="h-3 w-full animate-pulse rounded bg-white/[0.06]" />
                      <div className="h-3 w-11/12 animate-pulse rounded bg-white/[0.06]" />
                      <div className="h-3 w-3/4 animate-pulse rounded bg-white/[0.06]" />
                    </div>
                  ) : analysis && analysis.excerpt ? (
                    <div className="scroll-contain mt-3 max-h-56 overflow-y-auto rounded-[10px] border border-white/[0.08] bg-[#0E1016] p-3.5 text-xs leading-relaxed text-[#D1D5DB] whitespace-pre-line select-text sm:text-[13px]">
                      {analysis.excerpt}
                    </div>
                  ) : (
                    <div className="mt-3 rounded-[10px] border border-white/[0.08] bg-[#0E1016] px-3.5 py-4 text-xs leading-relaxed text-[#9CA3AF]">
                      No se encontró texto seleccionable en este documento.
                      Recomendamos usar el modo{' '}
                      <span className="font-medium text-[#F3F4F6]">
                        Páginas como imágenes (Alta nitidez)
                      </span>{' '}
                      para conservar cada página intacta dentro de Word.
                    </div>
                  )}
                </section>
              </div>

              {/* Right Column: Conversion Mode & Export Panel */}
              <aside
                data-pdftoword-animate
                aria-label="Configuración de conversión a Word"
                className="folio-panel min-w-0 space-y-4 rounded-[14px] p-4 sm:p-5 lg:sticky lg:top-20"
              >
                <h3 className="text-[16px] font-bold text-[#F3F4F6]">
                  Modo de conversión
                </h3>

                {/* Mode Radiogroup */}
                <div
                  role="radiogroup"
                  aria-label="Modo de conversión de PDF a Word"
                  className="space-y-2"
                >
                  {/* Mode 1: Editable Text */}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={conversionMode === 'editable-text'}
                    disabled={isAnalyzing || isConverting}
                    onClick={() => setConversionMode('editable-text')}
                    className={`folio-pressable flex w-full items-start gap-3 rounded-[12px] border p-3 text-left disabled:cursor-not-allowed disabled:opacity-50 ${
                      conversionMode === 'editable-text'
                        ? 'border-[#6366F1] bg-[#6366F1]/[0.12]'
                        : 'border-white/[0.08] bg-[#1A1D26]'
                    }`}
                  >
                    <div
                      className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border ${
                        conversionMode === 'editable-text'
                          ? 'border-[#818CF8] bg-[#6366F1] text-[#F3F4F6]'
                          : 'border-white/[0.20] bg-transparent'
                      }`}
                    >
                      {conversionMode === 'editable-text' ? (
                        <Check className="h-3 w-3" aria-hidden="true" />
                      ) : null}
                    </div>

                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[14.5px] font-semibold text-[#F3F4F6]">
                          Texto editable
                        </span>
                        {analysis?.isLikelyScanned ? (
                          <span className="rounded-full border border-white/[0.10] bg-[#13151B] px-2 py-0.5 text-[11px] font-semibold text-[#B0B8C9]">
                            Poco texto
                          </span>
                        ) : analysis ? (
                          <span className="rounded-full border border-[#34D399]/30 bg-[#34D399]/12 px-2 py-0.5 text-[11px] font-semibold text-[#6EE7B7]">
                            Recomendado
                          </span>
                        ) : null}
                      </div>
                      <p className="text-[13px] text-[#B0B8C9]">
                        Títulos y párrafos listos para editar.
                      </p>
                    </div>
                  </button>

                  {/* Mode 2: Pages as Crisp Images */}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={conversionMode === 'page-images'}
                    disabled={isAnalyzing || isConverting}
                    onClick={() => setConversionMode('page-images')}
                    className={`folio-pressable flex w-full items-start gap-3 rounded-[12px] border p-3 text-left disabled:cursor-not-allowed disabled:opacity-50 ${
                      conversionMode === 'page-images'
                        ? 'border-[#6366F1] bg-[#6366F1]/[0.12]'
                        : 'border-white/[0.08] bg-[#1A1D26]'
                    }`}
                  >
                    <div
                      className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border ${
                        conversionMode === 'page-images'
                          ? 'border-[#818CF8] bg-[#6366F1] text-[#F3F4F6]'
                          : 'border-white/[0.20] bg-transparent'
                      }`}
                    >
                      {conversionMode === 'page-images' ? (
                        <Check className="h-3 w-3" aria-hidden="true" />
                      ) : null}
                    </div>

                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[14.5px] font-semibold text-[#F3F4F6]">
                          Páginas como imágenes
                        </span>
                        {analysis?.isLikelyScanned ? (
                          <span className="rounded-full border border-[#FBBF24]/35 bg-[#FBBF24]/15 px-2 py-0.5 text-[11px] font-semibold text-[#FDE68A]">
                            Recomendado
                          </span>
                        ) : null}
                      </div>
                      <p className="text-[13px] text-[#B0B8C9]">
                        Cada página intacta en alta nitidez.
                      </p>
                    </div>
                  </button>
                </div>

                {/* Editable Output Filename */}
                <div className="space-y-1.5">
                  <label
                    htmlFor={filenameInputId}
                    className="block text-[13.5px] font-semibold text-[#B0B8C9]"
                  >
                    Archivo
                  </label>
                  <div className="flex items-center rounded-[10px] border border-white/[0.10] bg-[#0E1016] focus-within:border-[#818CF8] focus-within:ring-1 focus-within:ring-[#818CF8]/40">
                    <input
                      id={filenameInputId}
                      type="text"
                      value={outputName}
                      onChange={(event) => setOutputName(event.target.value)}
                      disabled={isConverting}
                      placeholder="Documento"
                      autoCorrect="off"
                      spellCheck={false}
                      enterKeyHint="done"
                      className="min-h-[44px] w-full min-w-0 bg-transparent px-3 text-base font-medium text-[#F3F4F6] placeholder-[#7E879B] focus:outline-none disabled:opacity-50 sm:text-[14.5px]"
                    />
                    <span className="font-mono-meta shrink-0 border-l border-white/[0.08] px-2.5 text-[13px] font-medium text-[#7E879B] select-none">
                      .docx
                    </span>
                  </div>
                </div>

                {/* Live Progress Bar */}
                {progress ? (
                  <div
                    className="space-y-2 rounded-[10px] border border-[#6366F1]/25 bg-[#6366F1]/[0.08] p-3"
                    role="status"
                    aria-live="polite"
                  >
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="flex min-w-0 items-center gap-2 font-medium text-[#F3F4F6]">
                        <Loader2
                          className="h-3.5 w-3.5 shrink-0 animate-spin text-[#818CF8]"
                          aria-hidden="true"
                        />
                        <span className="truncate">{progressLabel}</span>
                      </span>
                      <span className="font-mono-meta shrink-0 text-[#C7D2FE] tabular-nums">
                        {progressPercent}%
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/[0.08]">
                      <div
                        className="h-full rounded-full bg-[#6366F1]"
                        style={{
                          width: `${Math.max(8, progressPercent)}%`,
                          transition: 'width 180ms ease-out',
                        }}
                      />
                    </div>
                  </div>
                ) : null}

                {/* Primary Export CTA */}
                <button
                  type="button"
                  disabled={!canConvert}
                  onClick={() => {
                    void handleConvertAndDownload();
                  }}
                  className="folio-accent-btn inline-flex min-h-[46px] w-full items-center justify-center gap-2 rounded-[10px] px-4 py-2.5 text-[15px] font-bold shadow-[0_1px_2px_rgba(10,11,14,0.36)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {isConverting ? (
                    <Loader2
                      className="h-4 w-4 animate-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    <Download className="h-4 w-4" aria-hidden="true" />
                  )}
                  <span>
                    {isConverting
                      ? 'Generando documento Word…'
                      : 'Descargar Word (.docx)'}
                  </span>
                </button>
              </aside>
            </div>
          )}

          {/* Mobile Fixed Bottom Action Bar */}
          {!loadError ? (
            <div
              data-folio-chrome="true"
              className="safe-bottom-bar fixed inset-x-0 bottom-0 z-30 border-t border-white/[0.08] bg-[#13151B]/95 px-3 pt-2.5 backdrop-blur-md md:hidden"
            >
              {progress ? (
                <div className="mb-2 flex items-center justify-between gap-2 text-[11px] text-[#9CA3AF] tabular-nums">
                  <span className="truncate">{progressLabel}</span>
                  <span className="font-mono-meta text-[#C7D2FE]">
                    {progressPercent}%
                  </span>
                </div>
              ) : null}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={isAnalyzing || isConverting}
                  onClick={() =>
                    setConversionMode((prev) =>
                      prev === 'editable-text' ? 'page-images' : 'editable-text',
                    )
                  }
                  aria-label="Cambiar modo de conversión"
                  className="folio-interactive inline-flex min-h-[44px] shrink-0 items-center justify-center gap-1.5 rounded-[10px] px-3 text-xs font-medium text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {conversionMode === 'editable-text' ? (
                    <>
                      <FileText
                        className="h-4 w-4 text-[#818CF8]"
                        aria-hidden="true"
                      />
                      <span>Texto</span>
                    </>
                  ) : (
                    <>
                      <ImageIcon
                        className="h-4 w-4 text-[#FBBF24]"
                        aria-hidden="true"
                      />
                      <span>Imágenes</span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  disabled={!canConvert}
                  onClick={() => {
                    void handleConvertAndDownload();
                  }}
                  className="folio-accent-btn inline-flex min-h-[44px] flex-1 items-center justify-center gap-2 rounded-[10px] px-4 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {isConverting ? (
                    <Loader2
                      className="h-4 w-4 animate-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    <Download className="h-4 w-4" aria-hidden="true" />
                  )}
                  <span>
                    {isConverting
                      ? 'Convirtiendo…'
                      : 'Descargar Word (.docx)'}
                  </span>
                </button>
              </div>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
