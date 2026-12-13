import { useGSAP } from '@gsap/react';
import gsap from 'gsap';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  Eye,
  FileText,
  Info,
  Loader2,
  Maximize2,
  Printer,
  RefreshCw,
  Trash2,
  ZoomIn,
  ZoomOut,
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
import { convertDocxToPdf, renderDocxPreview } from '../lib/docxToPdf';
import {
  downloadBlob,
  ensureExtension,
  formatBytes,
  stripExtension,
} from '../lib/format';
import { printPdfDocument } from '../lib/printPdf';
import type { GeneratedPdfDocument, WordToPdfModuleProps } from '../types/app';
import { DropZone } from './DropZone';

gsap.registerPlugin(useGSAP);

const DOCX_ACCEPT =
  '.docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const DOCX_ALLOWED_EXTENSIONS = ['.docx'];
const MIN_MANUAL_ZOOM = 0.5;
const MAX_MANUAL_ZOOM = 1.6;
const ZOOM_STEP = 0.15;

type BusyAction = 'preview' | 'download' | 'print' | null;

interface LoadedDocxState {
  file: File;
  bytes: Uint8Array;
}

interface ExportProgress {
  current: number;
  total: number;
}

export function WordToPdfModule({ onOpenPreview }: WordToPdfModuleProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const stageViewportRef = useRef<HTMLDivElement>(null);
  const styleHostRef = useRef<HTMLDivElement>(null);
  const bodyHostRef = useRef<HTMLDivElement>(null);
  const loadGenRef = useRef(0);

  const [loadedDoc, setLoadedDoc] = useState<LoadedDocxState | null>(null);
  const [outputName, setOutputName] = useState('');
  const [isRenderingPreview, setIsRenderingPreview] = useState(false);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [pageCount, setPageCount] = useState<number>(0);

  const [naturalSize, setNaturalSize] = useState({ width: 794, height: 1123 });
  const [stageWidth, setStageWidth] = useState(0);
  const [zoomMode, setZoomMode] = useState<'fit' | 'manual'>('fit');
  const [manualZoom, setManualZoom] = useState(1);

  const [cachedPdf, setCachedPdf] = useState<GeneratedPdfDocument | null>(null);
  const [busyAction, setBusyAction] = useState<BusyAction>(null);
  const [exportProgress, setExportProgress] = useState<ExportProgress | null>(
    null,
  );

  const filenameInputId = useId();

  const resolvedPdfName = useMemo(
    () =>
      ensureExtension(
        outputName,
        '.pdf',
        loadedDoc ? stripExtension(loadedDoc.file.name) : 'Documento',
      ),
    [outputName, loadedDoc],
  );

  // Subtle entrance when switching between empty dropzone and loaded workspace.
  useGSAP(
    () => {
      const mm = gsap.matchMedia();
      mm.add('(prefers-reduced-motion: no-preference)', () => {
        const targets = containerRef.current?.querySelectorAll(
          '[data-word-animate]',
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
    { scope: containerRef, dependencies: [Boolean(loadedDoc)] },
  );

  // Measure preview stage viewport width for responsive mobile/desktop scaling.
  useEffect(() => {
    const viewport = stageViewportRef.current;
    if (!viewport || !loadedDoc) return;

    const updateWidth = (width: number) => {
      if (width > 0) {
        setStageWidth(width);
      }
    };

    updateWidth(viewport.clientWidth);

    if (typeof ResizeObserver === 'undefined') return;

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      updateWidth(entry.contentRect.width);
    });
    observer.observe(viewport);

    return () => observer.disconnect();
  }, [loadedDoc]);

  // Measure rendered natural unscaled DOCX dimensions so the scaled sizer box
  // matches exact height with zero horizontal overflow or extra trailing whitespace.
  useEffect(() => {
    const bodyEl = bodyHostRef.current;
    if (!bodyEl || !loadedDoc) return;

    const syncNaturalSize = () => {
      const w = Math.max(bodyEl.scrollWidth, bodyEl.offsetWidth);
      const h = Math.max(bodyEl.scrollHeight, bodyEl.offsetHeight);
      if (w > 100 && h > 100) {
        setNaturalSize((prev) =>
          Math.abs(prev.width - w) > 2 || Math.abs(prev.height - h) > 2
            ? { width: w, height: h }
            : prev,
        );
      }
    };

    syncNaturalSize();

    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(syncNaturalSize);
    observer.observe(bodyEl);

    return () => observer.disconnect();
  }, [loadedDoc, isRenderingPreview]);

  // Render loaded `.docx` into the local preview stage using `docx-preview`.
  useEffect(() => {
    if (!loadedDoc) return;

    const bodyEl = bodyHostRef.current;
    const styleEl = styleHostRef.current;
    if (!bodyEl || !styleEl) return;

    const generation = ++loadGenRef.current;
    let cancelled = false;

    setIsRenderingPreview(true);
    setRenderError(null);
    setCachedPdf(null);
    setExportProgress(null);

    renderDocxPreview(loadedDoc.bytes, bodyEl, styleEl)
      .then((metrics) => {
        if (cancelled || generation !== loadGenRef.current) return;
        setPageCount(metrics.pageCount);
        setNaturalSize({
          width: Math.max(
            bodyEl.scrollWidth,
            bodyEl.offsetWidth,
            metrics.naturalPageWidth,
          ),
          height: Math.max(
            bodyEl.scrollHeight,
            bodyEl.offsetHeight,
            metrics.naturalPageHeight,
          ),
        });
        setZoomMode('fit');
        setIsRenderingPreview(false);
      })
      .catch((error: unknown) => {
        if (cancelled || generation !== loadGenRef.current) return;
        console.error('Error al renderizar documento Word:', error);
        setRenderError(
          'No se pudo leer este archivo .docx. Verifica que no esté dañado ni protegido con contraseña.',
        );
        setIsRenderingPreview(false);
      });

    return () => {
      cancelled = true;
    };
  }, [loadedDoc]);

  const handleLoadFiles = useCallback(async (files: File[]) => {
    const file = files[0];
    if (!file) return;

    try {
      const buffer = await file.arrayBuffer();
      if (buffer.byteLength === 0) {
        toast.error('Archivo vacío', {
          description: 'El documento seleccionado no contiene datos.',
        });
        return;
      }

      setLoadedDoc({
        file,
        bytes: new Uint8Array(buffer),
      });
      setOutputName(stripExtension(file.name) || 'Documento');
      setCachedPdf(null);
      setPageCount(0);
      setRenderError(null);
    } catch {
      toast.error('No se pudo cargar el archivo', {
        description: 'Intenta seleccionar nuevamente tu documento Word (.docx).',
      });
    }
  }, []);

  const handleReplaceInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    if (!file.name.toLowerCase().endsWith('.docx')) {
      toast.error('Formato no compatible', {
        description: 'Selecciona un archivo Word con extensión .docx.',
      });
      return;
    }

    void handleLoadFiles([file]);
  };

  const handleClearDocument = () => {
    loadGenRef.current += 1;
    if (bodyHostRef.current) bodyHostRef.current.innerHTML = '';
    if (styleHostRef.current) styleHostRef.current.innerHTML = '';
    setLoadedDoc(null);
    setOutputName('');
    setPageCount(0);
    setRenderError(null);
    setIsRenderingPreview(false);
    setCachedPdf(null);
    setExportProgress(null);
    setBusyAction(null);
  };

  const fitScale = useMemo(() => {
    if (stageWidth <= 0 || naturalSize.width <= 0) return 1;
    const horizontalPadding = stageWidth < 640 ? 24 : 48;
    const available = Math.max(200, stageWidth - horizontalPadding);
    return Math.min(1, Math.max(0.28, available / naturalSize.width));
  }, [stageWidth, naturalSize.width]);

  const effectiveZoom = zoomMode === 'fit' ? fitScale : manualZoom;
  const zoomPercent = Math.round(effectiveZoom * 100);

  const handleZoomOut = () => {
    const base = zoomMode === 'fit' ? fitScale : manualZoom;
    const next = Math.max(
      MIN_MANUAL_ZOOM,
      Math.round((base - ZOOM_STEP) * 100) / 100,
    );
    setZoomMode('manual');
    setManualZoom(next);
  };

  const handleZoomIn = () => {
    const base = zoomMode === 'fit' ? fitScale : manualZoom;
    const next = Math.min(
      MAX_MANUAL_ZOOM,
      Math.round((base + ZOOM_STEP) * 100) / 100,
    );
    setZoomMode('manual');
    setManualZoom(next);
  };

  const handleFitZoom = () => {
    setZoomMode('fit');
  };

  const ensurePdfDocument =
    useCallback(async (): Promise<GeneratedPdfDocument> => {
      if (!loadedDoc) {
        throw new Error('Carga primero un documento Word (.docx).');
      }

      if (cachedPdf) {
        if (cachedPdf.suggestedName === resolvedPdfName) {
          return cachedPdf;
        }
        const renamed: GeneratedPdfDocument = {
          ...cachedPdf,
          suggestedName: resolvedPdfName,
        };
        setCachedPdf(renamed);
        return renamed;
      }

      const generation = loadGenRef.current;
      setExportProgress({ current: 0, total: Math.max(1, pageCount) });

      const generated = await convertDocxToPdf({
        suggestedName: resolvedPdfName,
        docxBytes: loadedDoc.bytes,
        sourceBody: bodyHostRef.current,
        sourceStyles: styleHostRef.current,
        scale: 2.5,
        onProgress: (current, total) => {
          if (generation !== loadGenRef.current) return;
          setExportProgress({ current, total });
        },
      });

      if (generation === loadGenRef.current) {
        setCachedPdf(generated);
        setPageCount(generated.pageCount);
      }

      return generated;
    }, [cachedPdf, loadedDoc, pageCount, resolvedPdfName]);

  const handleOpenPdfPreview = async () => {
    if (busyAction || isRenderingPreview || !loadedDoc || renderError) return;
    setBusyAction('preview');
    try {
      const pdfDoc = await ensurePdfDocument();
      onOpenPreview(pdfDoc);
    } catch (error: unknown) {
      console.error('Error al generar vista previa PDF:', error);
      toast.error('No se pudo generar la vista previa PDF', {
        description:
          error instanceof Error
            ? error.message
            : 'Ocurrió un problema al convertir el documento.',
      });
    } finally {
      setBusyAction(null);
      setExportProgress(null);
    }
  };

  const handleDownloadPdf = async () => {
    if (busyAction || isRenderingPreview || !loadedDoc || renderError) return;
    setBusyAction('download');
    try {
      const pdfDoc = await ensurePdfDocument();
      downloadBlob(pdfDoc.blob, resolvedPdfName);
      toast.success('Documento convertido a PDF', {
        description: `${resolvedPdfName} · ${formatBytes(pdfDoc.sizeBytes)}`,
      });
    } catch (error: unknown) {
      console.error('Error al descargar PDF:', error);
      toast.error('Error al convertir a PDF', {
        description:
          error instanceof Error
            ? error.message
            : 'No se pudo completar la exportación local.',
      });
    } finally {
      setBusyAction(null);
      setExportProgress(null);
    }
  };

  const handlePrintPdf = async () => {
    if (busyAction || isRenderingPreview || !loadedDoc || renderError) return;
    setBusyAction('print');
    try {
      const pdfDoc = await ensurePdfDocument();
      await printPdfDocument(pdfDoc.bytes, resolvedPdfName);
    } catch (error: unknown) {
      console.error('Error al imprimir PDF:', error);
      toast.error('No se pudo abrir la impresión', {
        description:
          error instanceof Error
            ? error.message
            : 'Intenta descargar el PDF e imprimirlo desde tu visor.',
      });
    } finally {
      setBusyAction(null);
      setExportProgress(null);
    }
  };

  const actionsDisabled =
    Boolean(busyAction) || isRenderingPreview || Boolean(renderError);

  const progressPercent =
    exportProgress && exportProgress.total > 0
      ? Math.min(
          100,
          Math.round((exportProgress.current / exportProgress.total) * 100),
        )
      : 0;

  const busyStatusLabel =
    busyAction === 'print'
      ? exportProgress
        ? `Preparando impresión (${exportProgress.current}/${exportProgress.total})…`
        : 'Preparando documento para imprimir…'
      : exportProgress && exportProgress.total > 0
        ? `Procesando página ${Math.min(exportProgress.current + 1, exportProgress.total)} de ${exportProgress.total}…`
        : 'Generando PDF local…';

  return (
    <div
      ref={containerRef}
      className={`w-full min-w-0 ${loadedDoc ? 'pb-28 md:pb-4' : ''}`}
    >
      {/* Scoped overrides for docx-preview default gray wrapper/shadow inside Folio's obsidian stage */}
      <style>{`
        .folio-docx-preview-stage .docx-wrapper {
          background: transparent !important;
          padding: 0 !important;
          margin: 0 !important;
          display: flex !important;
          flex-direction: column !important;
          align-items: center !important;
          gap: 20px !important;
        }
        .folio-docx-preview-stage .docx-wrapper > section.docx {
          background: #ffffff !important;
          border: 1px solid rgba(255, 255, 255, 0.10) !important;
          border-radius: 3px !important;
          margin-bottom: 0 !important;
          box-shadow:
            0 18px 40px -16px rgba(6, 7, 10, 0.65),
            0 4px 12px rgba(6, 7, 10, 0.35) !important;
        }
      `}</style>

      <input
        ref={replaceInputRef}
        type="file"
        accept={DOCX_ACCEPT}
        onChange={handleReplaceInputChange}
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
      />

      <header className="mb-4">
        <h1 className="text-[22px] font-bold tracking-[-0.02em] text-[#F3F4F6] sm:text-2xl">
          Word a PDF
        </h1>
        <p className="mt-0.5 text-[15px] text-[#B0B8C9]">
          Convierte documentos .docx listos para entregar.
        </p>
      </header>

      {!loadedDoc ? (
        <div data-word-animate className="space-y-4">
          <DropZone
            accept={DOCX_ACCEPT}
            allowedExtensions={DOCX_ALLOWED_EXTENSIONS}
            multiple={false}
            title="Sube o arrastra tu archivo Word"
            subtitle="Vista previa local inmediata · Formato .docx"
            hint="DOCX · 100% local"
            buttonLabel="Elegir Word"
            onFilesSelected={(files) => {
              void handleLoadFiles(files);
            }}
          />

          <div className="folio-panel flex items-center gap-2.5 rounded-[12px] px-4 py-3 text-[13px] text-[#B0B8C9]">
            <Info
              className="h-4 w-4 shrink-0 text-[#818CF8]"
              aria-hidden="true"
            />
            <p className="text-pretty">
              Renderizado 100% local. Fuentes especiales o elementos complejos pueden variar ligeramente.
            </p>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {/* Document Summary Header Bar */}
          <section
            data-word-animate
            aria-label="Documento Word cargado"
            className="folio-panel flex flex-col gap-3 rounded-[14px] p-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-4"
          >
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] border border-[#6366F1]/25 bg-[#6366F1]/14 text-[#818CF8]">
                <FileText className="h-5 w-5" aria-hidden="true" />
              </div>

              <div className="min-w-0 flex-1">
                <h2
                  className="truncate text-sm font-semibold text-[#F3F4F6] sm:text-[15px]"
                  title={loadedDoc.file.name}
                >
                  {loadedDoc.file.name}
                </h2>
                <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-[#9CA3AF] tabular-nums">
                  <span>{formatBytes(loadedDoc.file.size)}</span>
                  <span aria-hidden="true" className="text-white/20">
                    ·
                  </span>
                  <span>
                    {isRenderingPreview
                      ? 'Analizando páginas…'
                      : pageCount > 0
                        ? `${pageCount} ${pageCount === 1 ? 'página detectada' : 'páginas detectadas'}`
                        : 'Documento Word'}
                  </span>
                  {cachedPdf ? (
                    <>
                      <span aria-hidden="true" className="text-white/20">
                        ·
                      </span>
                      <span className="inline-flex items-center gap-1 text-[#34D399]">
                        <CheckCircle2
                          className="h-3.5 w-3.5"
                          aria-hidden="true"
                        />
                        PDF listo ({formatBytes(cachedPdf.sizeBytes)})
                      </span>
                    </>
                  ) : null}
                </div>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                disabled={Boolean(busyAction)}
                onClick={() => replaceInputRef.current?.click()}
                className="folio-interactive inline-flex min-h-[44px] flex-1 items-center justify-center gap-2 rounded-[10px] px-3.5 text-sm font-medium text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-50 sm:flex-none"
              >
                <RefreshCw className="h-4 w-4 text-[#9CA3AF]" aria-hidden="true" />
                <span>Cambiar</span>
              </button>

              <button
                type="button"
                disabled={Boolean(busyAction)}
                onClick={handleClearDocument}
                aria-label="Quitar documento Word"
                className="folio-interactive inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-[10px] px-3 text-sm font-medium text-[#9CA3AF] hover:text-[#F87171] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Trash2 className="h-4 w-4" aria-hidden="true" />
                <span className="hidden sm:inline">Quitar</span>
              </button>
            </div>
          </section>

          {/* Main Workspace Grid: Document Preview Stage + Right Export Controls */}
          <div className="grid min-w-0 grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
            {/* Left: Faithful Local Preview Stage */}
            <section
              data-word-animate
              aria-label="Vista previa local del documento Word"
              className="min-w-0 space-y-3"
            >
              <div className="folio-panel overflow-hidden rounded-[14px]">
                {/* Stage Toolbar */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] bg-[#13151B] px-3.5 py-2.5 sm:px-4">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="text-xs font-medium text-[#F3F4F6] sm:text-sm">
                      Vista previa local
                    </span>
                    {!isRenderingPreview && pageCount > 0 ? (
                      <span className="font-mono-meta rounded-md border border-white/[0.08] bg-[#1A1D26] px-2 py-0.5 text-[11px] text-[#9CA3AF] tabular-nums">
                        {pageCount} {pageCount === 1 ? 'pág.' : 'págs.'}
                      </span>
                    ) : null}
                  </div>

                  {/* Zoom Controls */}
                  <div
                    className="flex items-center gap-1"
                    role="group"
                    aria-label="Controles de zoom de vista previa"
                  >
                    <button
                      type="button"
                      disabled={
                        isRenderingPreview ||
                        Boolean(renderError) ||
                        effectiveZoom <= MIN_MANUAL_ZOOM + 0.01
                      }
                      onClick={handleZoomOut}
                      aria-label="Alejar vista previa"
                      className="folio-interactive inline-flex h-11 w-11 items-center justify-center rounded-[10px] text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-40 sm:h-9 sm:w-9"
                    >
                      <ZoomOut className="h-4 w-4" aria-hidden="true" />
                    </button>

                    <button
                      type="button"
                      disabled={isRenderingPreview || Boolean(renderError)}
                      onClick={handleFitZoom}
                      title="Ajustar al ancho disponible"
                      className={`folio-pressable inline-flex h-11 min-w-[60px] items-center justify-center rounded-[10px] border px-2.5 text-xs font-medium tabular-nums disabled:cursor-not-allowed disabled:opacity-40 sm:h-9 ${
                        zoomMode === 'fit'
                          ? 'border-[#6366F1]/40 bg-[#6366F1]/14 text-[#F3F4F6]'
                          : 'border-white/[0.08] bg-[#1A1D26] text-[#9CA3AF]'
                      }`}
                    >
                      {zoomPercent}%
                    </button>

                    <button
                      type="button"
                      disabled={
                        isRenderingPreview ||
                        Boolean(renderError) ||
                        effectiveZoom >= MAX_MANUAL_ZOOM - 0.01
                      }
                      onClick={handleZoomIn}
                      aria-label="Acercar vista previa"
                      className="folio-interactive inline-flex h-11 w-11 items-center justify-center rounded-[10px] text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-40 sm:h-9 sm:w-9"
                    >
                      <ZoomIn className="h-4 w-4" aria-hidden="true" />
                    </button>

                    <button
                      type="button"
                      disabled={
                        isRenderingPreview ||
                        Boolean(renderError) ||
                        zoomMode === 'fit'
                      }
                      onClick={handleFitZoom}
                      aria-label="Ajustar página al ancho"
                      className="folio-interactive hidden h-9 items-center justify-center gap-1.5 rounded-[10px] px-2.5 text-xs font-medium text-[#9CA3AF] disabled:cursor-not-allowed disabled:opacity-40 sm:inline-flex"
                    >
                      <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Ajustar</span>
                    </button>
                  </div>
                </div>

                {/* Dedicated Dark Document Stage (#0E1016) */}
                <div
                  ref={stageViewportRef}
                  className="folio-docx-preview-stage scroll-contain relative min-h-[340px] max-h-[64dvh] w-full overflow-auto bg-[#0E1016] lg:max-h-[72vh]"
                >
                  {/* Hidden style container where docx-preview writes document stylesheets */}
                  <div ref={styleHostRef} className="hidden" aria-hidden="true" />

                  {renderError ? (
                    <div className="flex min-h-[320px] flex-col items-center justify-center gap-4 px-6 py-10 text-center">
                      <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-[#F87171]/30 bg-[#F87171]/12 text-[#F87171]">
                        <AlertCircle className="h-6 w-6" aria-hidden="true" />
                      </div>
                      <div className="max-w-md space-y-1.5">
                        <p className="text-sm font-semibold text-[#F3F4F6]">
                          No se pudo previsualizar el documento
                        </p>
                        <p className="text-xs leading-relaxed text-[#9CA3AF]">
                          {renderError}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => replaceInputRef.current?.click()}
                        className="folio-accent-btn inline-flex min-h-[44px] items-center justify-center gap-2 rounded-[10px] px-4 text-sm font-medium"
                      >
                        <RefreshCw className="h-4 w-4" aria-hidden="true" />
                        <span>Elegir otro archivo .docx</span>
                      </button>
                    </div>
                  ) : null}

                  {/* Skeleton loading surface while docx-preview parses */}
                  {isRenderingPreview && !renderError ? (
                    <div
                      className="flex flex-col items-center gap-4 px-4 py-6 sm:px-8 sm:py-8"
                      role="status"
                      aria-live="polite"
                    >
                      <div className="w-full max-w-[520px] animate-pulse rounded-[6px] border border-white/[0.10] bg-[#1A1D26] p-6 sm:p-8">
                        <div className="h-4 w-2/5 rounded bg-white/[0.10]" />
                        <div className="mt-5 space-y-2.5">
                          <div className="h-3 w-full rounded bg-white/[0.06]" />
                          <div className="h-3 w-11/12 rounded bg-white/[0.06]" />
                          <div className="h-3 w-4/5 rounded bg-white/[0.06]" />
                        </div>
                        <div className="mt-7 space-y-2.5">
                          <div className="h-3 w-full rounded bg-white/[0.06]" />
                          <div className="h-3 w-full rounded bg-white/[0.06]" />
                          <div className="h-3 w-3/4 rounded bg-white/[0.06]" />
                        </div>
                        <div className="mt-7 h-28 w-full rounded bg-white/[0.04]" />
                      </div>
                      <p className="flex items-center gap-2 text-xs text-[#9CA3AF]">
                        <Loader2
                          className="h-3.5 w-3.5 animate-spin text-[#818CF8]"
                          aria-hidden="true"
                        />
                        <span>Renderizando páginas localmente…</span>
                      </p>
                    </div>
                  ) : null}

                  {/* Responsive scaled document wrapper: natural layout inside scaled sizer box */}
                  <div
                    className={`flex min-w-full justify-center px-3 py-4 sm:px-6 sm:py-6 ${
                      isRenderingPreview || renderError
                        ? 'pointer-events-none h-0 overflow-hidden opacity-0'
                        : 'opacity-100'
                    }`}
                    style={{ transition: 'opacity 180ms ease' }}
                  >
                    <div
                      className="relative shrink-0"
                      style={{
                        width: Math.max(
                          1,
                          Math.ceil(naturalSize.width * effectiveZoom),
                        ),
                        height: Math.max(
                          1,
                          Math.ceil(naturalSize.height * effectiveZoom),
                        ),
                      }}
                    >
                      <div
                        style={{
                          width: 'max-content',
                          transform: `scale(${effectiveZoom})`,
                          transformOrigin: 'top left',
                          position: 'absolute',
                          top: 0,
                          left: 0,
                        }}
                      >
                        <div ref={bodyHostRef} className="w-max" />
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* Honest Client-Side Fidelity Banner */}
              <div className="folio-panel flex items-center gap-2.5 rounded-[12px] px-3.5 py-2.5 text-[13px] text-[#B0B8C9]">
                <Info
                  className="h-4 w-4 shrink-0 text-[#818CF8]"
                  aria-hidden="true"
                />
                <p className="text-pretty">
                  Renderizado 100% local. Fuentes especiales o elementos complejos pueden variar ligeramente.
                </p>
              </div>
            </section>

            {/* Right: Export Options & Actions Panel */}
            <aside
              data-word-animate
              aria-label="Opciones de exportación a PDF"
              className="folio-panel min-w-0 space-y-4 rounded-[14px] p-4 sm:p-5 lg:sticky lg:top-20"
            >
              <h3 className="text-[16px] font-bold text-[#F3F4F6]">
                Exportar PDF
              </h3>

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
                    disabled={Boolean(busyAction)}
                    placeholder="Documento"
                    autoCorrect="off"
                    spellCheck={false}
                    enterKeyHint="done"
                    className="min-h-[44px] w-full min-w-0 bg-transparent px-3 text-base font-medium text-[#F3F4F6] placeholder-[#7E879B] focus:outline-none disabled:opacity-50 sm:text-[14.5px]"
                  />
                  <span className="font-mono-meta shrink-0 border-l border-white/[0.08] px-2.5 text-[13px] font-medium text-[#7E879B] select-none">
                    .pdf
                  </span>
                </div>
              </div>

              {/* Live Conversion Progress */}
              {busyAction ? (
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
                      <span className="truncate">{busyStatusLabel}</span>
                    </span>
                    {exportProgress && exportProgress.total > 0 ? (
                      <span className="font-mono-meta shrink-0 text-[#C7D2FE] tabular-nums">
                        {progressPercent}%
                      </span>
                    ) : null}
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

              {/* Action Buttons (always visible on desktop; duplicated in mobile sticky bar) */}
              <div className="space-y-2.5 pt-1">
                <button
                  type="button"
                  disabled={actionsDisabled}
                  onClick={() => {
                    void handleDownloadPdf();
                  }}
                  className="folio-accent-btn inline-flex min-h-[46px] w-full items-center justify-center gap-2 rounded-[10px] px-4 py-2.5 text-[15px] font-bold shadow-[0_1px_2px_rgba(10,11,14,0.36)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busyAction === 'download' ? (
                    <Loader2
                      className="h-4 w-4 animate-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    <Download className="h-4 w-4" aria-hidden="true" />
                  )}
                  <span>
                    {busyAction === 'download'
                      ? 'Generando PDF…'
                      : 'Descargar PDF'}
                  </span>
                </button>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-1">
                  <button
                    type="button"
                    disabled={actionsDisabled}
                    onClick={() => {
                      void handleOpenPdfPreview();
                    }}
                    className="folio-interactive inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-[10px] px-3.5 text-[14.5px] font-semibold text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {busyAction === 'preview' ? (
                      <Loader2
                        className="h-4 w-4 animate-spin text-[#818CF8]"
                        aria-hidden="true"
                      />
                    ) : (
                      <Eye
                        className="h-4 w-4 text-[#818CF8]"
                        aria-hidden="true"
                      />
                    )}
                    <span>Vista previa</span>
                  </button>

                  <button
                    type="button"
                    disabled={actionsDisabled}
                    onClick={() => {
                      void handlePrintPdf();
                    }}
                    className="folio-interactive inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-[10px] px-3.5 text-[14.5px] font-semibold text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {busyAction === 'print' ? (
                      <Loader2
                        className="h-4 w-4 animate-spin text-[#B0B8C9]"
                        aria-hidden="true"
                      />
                    ) : (
                      <Printer
                        className="h-4 w-4 text-[#B0B8C9]"
                        aria-hidden="true"
                      />
                    )}
                    <span>Imprimir</span>
                  </button>
                </div>
              </div>
            </aside>
          </div>

          {/* Mobile Fixed Bottom Action Bar */}
          {!renderError ? (
            <div
              data-folio-chrome="true"
              className="safe-bottom-bar fixed inset-x-0 bottom-0 z-30 border-t border-white/[0.08] bg-[#13151B]/95 px-3 pt-2.5 backdrop-blur-md md:hidden"
            >
              {busyAction && exportProgress && exportProgress.total > 0 ? (
                <div className="mb-2 flex items-center justify-between gap-2 text-[11px] text-[#9CA3AF] tabular-nums">
                  <span className="truncate">{busyStatusLabel}</span>
                  <span className="font-mono-meta text-[#C7D2FE]">
                    {progressPercent}%
                  </span>
                </div>
              ) : null}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={actionsDisabled}
                  onClick={() => {
                    void handleOpenPdfPreview();
                  }}
                  aria-label="Vista previa PDF"
                  className="folio-interactive inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-[10px] px-3 text-xs font-medium text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busyAction === 'preview' ? (
                    <Loader2
                      className="h-4 w-4 animate-spin text-[#818CF8]"
                      aria-hidden="true"
                    />
                  ) : (
                    <Eye className="h-4 w-4 text-[#818CF8]" aria-hidden="true" />
                  )}
                  <span>Previa</span>
                </button>

                <button
                  type="button"
                  disabled={actionsDisabled}
                  onClick={() => {
                    void handlePrintPdf();
                  }}
                  aria-label="Imprimir PDF"
                  className="folio-interactive inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[10px] px-3 text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busyAction === 'print' ? (
                    <Loader2
                      className="h-4 w-4 animate-spin text-[#9CA3AF]"
                      aria-hidden="true"
                    />
                  ) : (
                    <Printer
                      className="h-4 w-4 text-[#9CA3AF]"
                      aria-hidden="true"
                    />
                  )}
                </button>

                <button
                  type="button"
                  disabled={actionsDisabled}
                  onClick={() => {
                    void handleDownloadPdf();
                  }}
                  className="folio-accent-btn inline-flex min-h-[44px] flex-1 items-center justify-center gap-2 rounded-[10px] px-4 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busyAction === 'download' ? (
                    <Loader2
                      className="h-4 w-4 animate-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    <Download className="h-4 w-4" aria-hidden="true" />
                  )}
                  <span>
                    {busyAction === 'download' ? 'Convirtiendo…' : 'Descargar PDF'}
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
