import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from 'react';
import gsap from 'gsap';
import { useGSAP } from '@gsap/react';
import {
  Camera,
  Check,
  Download,
  Eye,
  FileText,
  Layers,
  Loader2,
  Plus,
  Printer,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import type {
  CompressionLevel,
  GeneratedPdfDocument,
  ImageItem,
  ImagesToPdfModuleProps,
  PageSizeMode,
  RotationDegrees,
  ScannerFilter,
} from '../types/app';
import { DropZone } from './DropZone';
import { ImageCard, type DropPosition } from './ImageCard';
import { downloadBlob, ensureExtension, formatBytes } from '../lib/format';
import {
  estimateImagesPdfSizeBytes,
  generateFilteredPreviewUrl,
  ingestImageFile,
} from '../lib/imageProcessor';
import {
  buildPdfFromImages,
  PdfBuildCancelledError,
  type BuildPdfCancellationSignal,
} from '../lib/imagesToPdf';
import { printPdfDocument } from '../lib/printPdf';

gsap.registerPlugin(useGSAP);

const IMAGE_ACCEPT =
  '.jpg,.jpeg,.png,.webp,.heic,.heif,image/jpeg,image/png,image/webp,image/heic,image/heif';
const IMAGE_ALLOWED_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif'];
const DEFAULT_FILENAME = 'Deber_Academico.pdf';
const AUTO_BUILD_MAX_PAGES = 12;
const AUTO_BUILD_MAX_RAW_BYTES = 80 * 1024 * 1024;
const AUTO_BUILD_DEBOUNCE_MS = 260;

const COMPRESSION_OPTIONS: ReadonlyArray<{
  value: CompressionLevel;
  title: string;
  badge: string;
  description: string;
  shortLabel: string;
}> = [
  {
    value: 'lossless',
    title: 'Máxima nitidez',
    badge: 'Sin pérdida',
    description: 'Calidad original intacta (100%).',
    shortLabel: 'Máxima',
  },
  {
    value: 'balanced',
    title: 'Equilibrado',
    badge: 'Menos peso',
    description: 'Letra muy nítida · Hasta 2800 px.',
    shortLabel: 'Equilibrado',
  },
  {
    value: 'light',
    title: 'Ligero',
    badge: 'Mínimo MB',
    description: 'Envío rápido · Hasta 1850 px.',
    shortLabel: 'Ligero',
  },
];

const GLOBAL_FILTER_OPTIONS: ReadonlyArray<{
  value: ScannerFilter;
  label: string;
}> = [
  { value: 'original', label: 'Original' },
  { value: 'crisp-color', label: 'Nítido' },
  { value: 'scanner-bw', label: 'Escáner B/N' },
];

function getDownloadToastTitle(compression: CompressionLevel): string {
  switch (compression) {
    case 'lossless':
      return 'PDF generado a máxima calidad';
    case 'balanced':
      return 'PDF generado en calidad equilibrada';
    case 'light':
      return 'PDF ligero generado';
  }
}

function nextRotation90(current: RotationDegrees): RotationDegrees {
  const next = (current + 90) % 360;
  if (next === 90 || next === 180 || next === 270) {
    return next;
  }
  return 0;
}

export function ImagesToPdfModule({ onOpenPreview }: ImagesToPdfModuleProps) {
  const [images, setImages] = useState<ImageItem[]>([]);
  const [compression, setCompression] = useState<CompressionLevel>('lossless');
  const [pageSizeMode, setPageSizeMode] = useState<PageSizeMode>('a4-auto');
  const [filenameInput, setFilenameInput] = useState<string>(DEFAULT_FILENAME);
  const [globalFilter, setGlobalFilter] = useState<ScannerFilter>('crisp-color');

  const [ingestProgress, setIngestProgress] = useState<{
    current: number;
    total: number;
    label: string;
  } | null>(null);

  const [cachedPdf, setCachedPdf] = useState<{
    fingerprint: string;
    doc: GeneratedPdfDocument;
  } | null>(null);
  const [isAutoBuilding, setIsAutoBuilding] = useState(false);

  const [activeAction, setActiveAction] = useState<'preview' | 'download' | 'print' | null>(null);
  const [exportProgress, setExportProgress] = useState<{
    current: number;
    total: number;
  } | null>(null);

  // Desktop drag-and-drop reorder state
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{
    id: string;
    position: DropPosition;
  } | null>(null);
  const [isToolbarFileDrag, setIsToolbarFileDrag] = useState(false);
  const toolbarDragDepthRef = useRef(0);

  const gridRef = useRef<HTMLDivElement>(null);
  const mobileGalleryInputRef = useRef<HTMLInputElement>(null);
  const mobileCameraInputRef = useRef<HTMLInputElement>(null);

  const isMountedRef = useRef(true);
  const imagesRef = useRef<ImageItem[]>(images);
  imagesRef.current = images;

  const trackedUrlsRef = useRef<Set<string>>(new Set());
  const animatedIdsRef = useRef<Set<string>>(new Set());
  const filterOpCounterRef = useRef<Map<string, number>>(new Map());
  const autoBuildSignalRef = useRef<BuildPdfCancellationSignal | null>(null);
  const validatedFilenameRef = useRef<string>(DEFAULT_FILENAME);

  const registerUrl = useCallback((url: string | null) => {
    if (url) {
      trackedUrlsRef.current.add(url);
    }
  }, []);

  const revokeUrlSafe = useCallback((url: string | null) => {
    if (!url) return;
    trackedUrlsRef.current.delete(url);
    URL.revokeObjectURL(url);
  }, []);

  // Strict memory cleanup on unmount (and StrictMode-safe mount tracking)
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (autoBuildSignalRef.current) {
        autoBuildSignalRef.current.cancelled = true;
      }
      for (const url of trackedUrlsRef.current) {
        URL.revokeObjectURL(url);
      }
      trackedUrlsRef.current.clear();
    };
  }, []);

  const totalOriginalBytes = useMemo(
    () => images.reduce((acc, item) => acc + item.sizeBytes, 0),
    [images],
  );

  const hasProcessingFilter = useMemo(
    () => images.some((item) => item.isProcessingFilter),
    [images],
  );

  const buildFingerprint = useMemo(() => {
    if (images.length === 0) return '';
    const pagesSig = images
      .map((item) => `${item.id}:${item.rotation}:${item.filter}`)
      .join('|');
    return `${pagesSig}::${compression}::${pageSizeMode}`;
  }, [images, compression, pageSizeMode]);

  const validatedFilename = useMemo(
    () => ensureExtension(filenameInput, '.pdf', 'Deber_Academico'),
    [filenameInput],
  );
  validatedFilenameRef.current = validatedFilename;

  const estimatedBytes = useMemo(
    () => estimateImagesPdfSizeBytes(images, compression),
    [images, compression],
  );

  const hasExactCachedPdf =
    cachedPdf !== null && buildFingerprint !== '' && cachedPdf.fingerprint === buildFingerprint;

  const displayPdfBytes = hasExactCachedPdf ? cachedPdf.doc.sizeBytes : estimatedBytes;

  const savingsPercent = useMemo(() => {
    if (totalOriginalBytes <= 0 || displayPdfBytes <= 0) return null;
    if (displayPdfBytes >= totalOriginalBytes * 0.96) return null;
    return Math.round(((totalOriginalBytes - displayPdfBytes) / totalOriginalBytes) * 100);
  }, [totalOriginalBytes, displayPdfBytes]);

  // Subtle GSAP card entrance stagger for newly added pages (respects prefers-reduced-motion)
  const imageIdsSignature = useMemo(() => images.map((item) => item.id).join(','), [images]);

  useGSAP(
    () => {
      const container = gridRef.current;
      if (!container) return;

      const currentIds = new Set(imagesRef.current.map((img) => img.id));
      for (const knownId of Array.from(animatedIdsRef.current)) {
        if (!currentIds.has(knownId)) {
          animatedIdsRef.current.delete(knownId);
        }
      }

      const cardElements = Array.from(
        container.querySelectorAll<HTMLElement>('[data-image-card-id]'),
      );
      const newlyEntered: HTMLElement[] = [];

      for (const el of cardElements) {
        const id = el.dataset.imageCardId;
        if (id && !animatedIdsRef.current.has(id)) {
          animatedIdsRef.current.add(id);
          newlyEntered.push(el);
        }
      }

      if (newlyEntered.length === 0) return;

      const prefersReducedMotion =
        typeof window !== 'undefined' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;

      if (prefersReducedMotion) {
        gsap.from(newlyEntered, {
          opacity: 0,
          duration: 0.16,
          ease: 'power2.out',
          clearProps: 'opacity',
        });
        return;
      }

      gsap.from(newlyEntered, {
        opacity: 0,
        y: 12,
        scale: 0.97,
        duration: 0.28,
        stagger: Math.min(0.05, 0.24 / Math.max(1, newlyEntered.length)),
        ease: 'power3.out',
        clearProps: 'transform,opacity',
      });
    },
    { scope: gridRef, dependencies: [imageIdsSignature] },
  );

  // Background real-PDF computation so the size readout reflects exact verifiable PDF bytes
  // across all 3 compression tiers and Preview/Download/Print open instantaneously.
  useEffect(() => {
    if (autoBuildSignalRef.current) {
      autoBuildSignalRef.current.cancelled = true;
      autoBuildSignalRef.current = null;
    }

    if (images.length === 0) {
      setCachedPdf(null);
      setIsAutoBuilding(false);
      return;
    }

    if (hasProcessingFilter || activeAction !== null) {
      setIsAutoBuilding(false);
      return;
    }

    if (cachedPdf && cachedPdf.fingerprint === buildFingerprint) {
      setIsAutoBuilding(false);
      return;
    }

    // For very large batches (>12 pages or >80 MB raw), keep fast synchronous estimate until export
    if (images.length > AUTO_BUILD_MAX_PAGES || totalOriginalBytes > AUTO_BUILD_MAX_RAW_BYTES) {
      setIsAutoBuilding(false);
      return;
    }

    const signal: BuildPdfCancellationSignal = { cancelled: false };
    autoBuildSignalRef.current = signal;

    const timerId = window.setTimeout(async () => {
      if (signal.cancelled || !isMountedRef.current) return;
      setIsAutoBuilding(true);

      try {
        const doc = await buildPdfFromImages(images, {
          compression,
          pageSizeMode,
          filename: validatedFilenameRef.current,
          signal,
        });

        if (!signal.cancelled && isMountedRef.current) {
          setCachedPdf({ fingerprint: buildFingerprint, doc });
        }
      } catch (error) {
        if (!(error instanceof PdfBuildCancelledError)) {
          // Silent fallback to synchronous estimate; explicit user actions surface errors via toast
        }
      } finally {
        if (!signal.cancelled && isMountedRef.current) {
          setIsAutoBuilding(false);
        }
      }
    }, AUTO_BUILD_DEBOUNCE_MS);

    return () => {
      signal.cancelled = true;
      window.clearTimeout(timerId);
    };
  }, [
    images,
    compression,
    pageSizeMode,
    buildFingerprint,
    hasProcessingFilter,
    activeAction,
    totalOriginalBytes,
    cachedPdf,
  ]);

  // Append newly selected photos (never wipes existing items)
  const handleFilesSelected = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;

      const addedItems: ImageItem[] = [];
      let heicConvertedCount = 0;
      const failedNames: string[] = [];

      setIngestProgress({
        current: 0,
        total: files.length,
        label: files.length === 1 ? `Cargando ${files[0].name}…` : `Cargando ${files.length} imágenes…`,
      });

      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        if (!isMountedRef.current) break;

        setIngestProgress({
          current: i + 1,
          total: files.length,
          label: `Procesando ${i + 1} de ${files.length}: ${file.name}`,
        });

        try {
          const item = await ingestImageFile(file, {
            onStatus: (statusMessage) => {
              if (!isMountedRef.current) return;
              setIngestProgress({
                current: i + 1,
                total: files.length,
                label: `${statusMessage} (${i + 1}/${files.length})`,
              });
            },
          });

          if (!isMountedRef.current) {
            URL.revokeObjectURL(item.originalUrl);
            break;
          }

          registerUrl(item.originalUrl);
          if (item.wasHeic) {
            heicConvertedCount += 1;
          }
          addedItems.push(item);
        } catch (error) {
          const reason = error instanceof Error ? error.message : 'Formato no válido';
          failedNames.push(`${file.name || 'imagen'} (${reason})`);
        }
      }

      if (!isMountedRef.current) return;
      setIngestProgress(null);

      if (addedItems.length > 0) {
        setImages((prev) => [...prev, ...addedItems]);

        if (heicConvertedCount > 0) {
          toast.success(
            addedItems.length === 1
              ? 'Foto HEIC convertida y añadida'
              : `${addedItems.length} fotos añadidas (${heicConvertedCount} HEIC convertidas)`,
          );
        } else if (imagesRef.current.length > 0) {
          toast.success(
            addedItems.length === 1
              ? '1 página añadida al documento'
              : `${addedItems.length} páginas añadidas al documento`,
          );
        }
      }

      if (failedNames.length > 0) {
        toast.error(
          failedNames.length === 1
            ? 'No se pudo cargar una imagen'
            : `No se pudieron cargar ${failedNames.length} imágenes`,
          {
            description: failedNames.slice(0, 2).join(' · '),
          },
        );
      }
    },
    [registerUrl],
  );

  const validateAndIngestFiles = useCallback(
    (files: File[]) => {
      if (files.length === 0) return;

      const validFiles: File[] = [];
      const rejectedNames: string[] = [];

      for (const file of files) {
        const lowerName = file.name.toLowerCase();
        const dotIdx = lowerName.lastIndexOf('.');
        const ext = dotIdx > 0 ? lowerName.slice(dotIdx) : '';
        const isAllowedExt = ext !== '' && IMAGE_ALLOWED_EXTENSIONS.includes(ext);
        const isImageMime = file.type.toLowerCase().startsWith('image/');

        if (isAllowedExt || (ext === '' && isImageMime)) {
          validFiles.push(file);
        } else {
          rejectedNames.push(file.name || 'archivo sin nombre');
        }
      }

      if (rejectedNames.length > 0) {
        toast.error(
          rejectedNames.length === 1
            ? 'Formato de archivo no compatible'
            : `${rejectedNames.length} archivos no compatibles`,
          {
            description: `${rejectedNames.slice(0, 2).join(', ')}. Admitidos: JPG, PNG, WEBP, HEIC.`,
          },
        );
      }

      if (validFiles.length > 0) {
        void handleFilesSelected(validFiles);
      }
    },
    [handleFilesSelected],
  );

  const handleMobileInputChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const files = event.target.files ? Array.from(event.target.files) : [];
      event.target.value = '';
      validateAndIngestFiles(files);
    },
    [validateAndIngestFiles],
  );

  const isExternalFileDrag = (event: DragEvent<HTMLElement>): boolean =>
    !draggingId && Array.from(event.dataTransfer.types).includes('Files');

  const handleToolbarDragEnter = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (!isExternalFileDrag(event)) return;
      event.preventDefault();
      event.stopPropagation();
      toolbarDragDepthRef.current += 1;
      setIsToolbarFileDrag(true);
    },
    [draggingId],
  );

  const handleToolbarDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (!isExternalFileDrag(event)) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'copy';
    },
    [draggingId],
  );

  const handleToolbarDragLeave = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (!isExternalFileDrag(event)) return;
      event.preventDefault();
      event.stopPropagation();
      toolbarDragDepthRef.current = Math.max(0, toolbarDragDepthRef.current - 1);
      if (toolbarDragDepthRef.current === 0) {
        setIsToolbarFileDrag(false);
      }
    },
    [draggingId],
  );

  const handleToolbarDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (!isExternalFileDrag(event)) return;
      event.preventDefault();
      event.stopPropagation();
      toolbarDragDepthRef.current = 0;
      setIsToolbarFileDrag(false);
      if (ingestProgress !== null || activeAction !== null) return;
      const files = event.dataTransfer.files ? Array.from(event.dataTransfer.files) : [];
      validateAndIngestFiles(files);
    },
    [draggingId, ingestProgress, activeAction, validateAndIngestFiles],
  );

  const handleRotateCard = useCallback((id: string) => {
    setImages((prev) =>
      prev.map((item) =>
        item.id === id ? { ...item, rotation: nextRotation90(item.rotation) } : item,
      ),
    );
  }, []);

  const handleRemoveCard = useCallback(
    (id: string) => {
      // Cancel any pending filter op for this card
      filterOpCounterRef.current.delete(id);
      setImages((prev) => {
        const target = prev.find((item) => item.id === id);
        if (target) {
          revokeUrlSafe(target.originalUrl);
          revokeUrlSafe(target.filteredUrl);
        }
        return prev.filter((item) => item.id !== id);
      });
    },
    [revokeUrlSafe],
  );

  const handleClearAll = useCallback(() => {
    if (autoBuildSignalRef.current) {
      autoBuildSignalRef.current.cancelled = true;
    }
    filterOpCounterRef.current.clear();
    animatedIdsRef.current.clear();
    for (const item of imagesRef.current) {
      revokeUrlSafe(item.originalUrl);
      revokeUrlSafe(item.filteredUrl);
    }
    setDraggingId(null);
    setDropTarget(null);
    setImages([]);
    setCachedPdf(null);
    toast.info('Lista de imágenes vaciada');
  }, [revokeUrlSafe]);

  const applyFilterToItem = useCallback(
    async (id: string, filter: ScannerFilter): Promise<boolean> => {
      const currentItem = imagesRef.current.find((item) => item.id === id);
      if (!currentItem) return false;

      const opId = (filterOpCounterRef.current.get(id) ?? 0) + 1;
      filterOpCounterRef.current.set(id, opId);

      // Returning to 'original' restores exact untouched original image immediately
      if (filter === 'original') {
        setImages((prev) =>
          prev.map((item) => {
            if (item.id !== id) return item;
            if (item.filteredUrl) {
              revokeUrlSafe(item.filteredUrl);
            }
            return {
              ...item,
              filter: 'original',
              filteredUrl: null,
              isProcessingFilter: false,
            };
          }),
        );
        return true;
      }

      setImages((prev) =>
        prev.map((item) =>
          item.id === id ? { ...item, filter, isProcessingFilter: true } : item,
        ),
      );

      try {
        const nextUrl = await generateFilteredPreviewUrl(currentItem, filter);
        const latestOp = filterOpCounterRef.current.get(id);
        const stillExists = imagesRef.current.some((item) => item.id === id);

        if (!isMountedRef.current || !stillExists || latestOp !== opId) {
          if (nextUrl) URL.revokeObjectURL(nextUrl);
          return false;
        }

        registerUrl(nextUrl);

        setImages((prev) =>
          prev.map((item) => {
            if (item.id !== id) return item;
            if (item.filteredUrl && item.filteredUrl !== nextUrl) {
              revokeUrlSafe(item.filteredUrl);
            }
            return {
              ...item,
              filter,
              filteredUrl: nextUrl,
              isProcessingFilter: false,
            };
          }),
        );
        return true;
      } catch {
        if (!isMountedRef.current) return false;
        setImages((prev) =>
          prev.map((item) =>
            item.id === id ? { ...item, isProcessingFilter: false } : item,
          ),
        );
        toast.error(`No se pudo aplicar el filtro a "${currentItem.name}"`);
        return false;
      }
    },
    [registerUrl, revokeUrlSafe],
  );

  const handleChangeCardFilter = useCallback(
    (id: string, filter: ScannerFilter) => {
      const target = imagesRef.current.find((item) => item.id === id);
      if (!target || (target.filter === filter && !target.isProcessingFilter)) return;
      void applyFilterToItem(id, filter);
    },
    [applyFilterToItem],
  );

  const handleApplyFilterToAll = useCallback(async () => {
    const snapshot = [...imagesRef.current];
    if (snapshot.length === 0) return;

    // Apply cleanly in sequence so mobile devices don't spike Canvas RAM simultaneously
    for (const item of snapshot) {
      if (!isMountedRef.current) return;
      await applyFilterToItem(item.id, globalFilter);
    }

    if (isMountedRef.current) {
      toast.success('Filtro aplicado a todas las páginas');
    }
  }, [applyFilterToItem, globalFilter]);

  const handleMoveUp = useCallback((index: number) => {
    if (index <= 0) return;
    setImages((prev) => {
      if (index >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      next.splice(index - 1, 0, moved);
      return next;
    });
  }, []);

  const handleMoveDown = useCallback((index: number) => {
    setImages((prev) => {
      if (index < 0 || index >= prev.length - 1) return prev;
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      next.splice(index + 1, 0, moved);
      return next;
    });
  }, []);

  // Desktop HTML5 drag & drop reordering
  const handleCardDragStart = useCallback(
    (id: string, event: DragEvent<HTMLElement>) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('button, input, select, textarea')) {
        event.preventDefault();
        return;
      }
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', id);
      setDraggingId(id);
      setDropTarget(null);
    },
    [],
  );

  const handleCardDragOver = useCallback(
    (targetId: string, event: DragEvent<HTMLElement>) => {
      // Ignore external OS file drags so DropZone handles them cleanly
      if (!draggingId || draggingId === targetId) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';

      const rect = event.currentTarget.getBoundingClientRect();
      const position: DropPosition =
        event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';

      setDropTarget((prev) =>
        prev?.id === targetId && prev.position === position
          ? prev
          : { id: targetId, position },
      );
    },
    [draggingId],
  );

  const handleCardDragLeave = useCallback((targetId: string) => {
    setDropTarget((prev) => (prev?.id === targetId ? null : prev));
  }, []);

  const handleCardDrop = useCallback(
    (targetId: string, event: DragEvent<HTMLElement>) => {
      if (!draggingId || draggingId === targetId) {
        setDraggingId(null);
        setDropTarget(null);
        return;
      }

      event.preventDefault();
      const position = dropTarget?.id === targetId ? dropTarget.position : 'before';

      setImages((prev) => {
        const fromIndex = prev.findIndex((item) => item.id === draggingId);
        const toIndex = prev.findIndex((item) => item.id === targetId);
        if (fromIndex === -1 || toIndex === -1 || fromIndex === toIndex) {
          return prev;
        }

        const next = [...prev];
        const [moved] = next.splice(fromIndex, 1);
        const adjustedTarget = next.findIndex((item) => item.id === targetId);
        const insertIndex = position === 'after' ? adjustedTarget + 1 : adjustedTarget;
        next.splice(insertIndex, 0, moved);
        return next;
      });

      setDraggingId(null);
      setDropTarget(null);
    },
    [draggingId, dropTarget],
  );

  const handleCardDragEnd = useCallback(() => {
    setDraggingId(null);
    setDropTarget(null);
  }, []);

  // Build or reuse the exact current PDF document
  const ensureCurrentPdf = useCallback(async (): Promise<GeneratedPdfDocument> => {
    const currentItems = imagesRef.current;
    if (currentItems.length === 0) {
      throw new Error('Agrega al menos una imagen para generar el PDF.');
    }

    if (cachedPdf && cachedPdf.fingerprint === buildFingerprint) {
      return {
        ...cachedPdf.doc,
        suggestedName: validatedFilename,
      };
    }

    if (autoBuildSignalRef.current) {
      autoBuildSignalRef.current.cancelled = true;
      autoBuildSignalRef.current = null;
    }

    setExportProgress({ current: 0, total: currentItems.length });
    try {
      const doc = await buildPdfFromImages(currentItems, {
        compression,
        pageSizeMode,
        filename: validatedFilename,
        onProgress: (current, total) => {
          if (isMountedRef.current) {
            setExportProgress({ current, total });
          }
        },
      });

      if (isMountedRef.current) {
        setCachedPdf({ fingerprint: buildFingerprint, doc });
      }
      return doc;
    } finally {
      if (isMountedRef.current) {
        setExportProgress(null);
      }
    }
  }, [cachedPdf, buildFingerprint, validatedFilename, compression, pageSizeMode]);

  const handleOpenPreviewAction = useCallback(async () => {
    if (activeAction !== null || imagesRef.current.length === 0) return;
    setActiveAction('preview');
    try {
      const doc = await ensureCurrentPdf();
      onOpenPreview(doc);
    } catch (error) {
      if (!(error instanceof PdfBuildCancelledError)) {
        toast.error('No se pudo preparar la vista previa del PDF', {
          description: error instanceof Error ? error.message : 'Intenta nuevamente.',
        });
      }
    } finally {
      if (isMountedRef.current) {
        setActiveAction(null);
      }
    }
  }, [activeAction, ensureCurrentPdf, onOpenPreview]);

  const handleDownloadPdfAction = useCallback(async () => {
    if (activeAction !== null || imagesRef.current.length === 0) return;
    setActiveAction('download');
    try {
      const doc = await ensureCurrentPdf();
      downloadBlob(doc.blob, doc.suggestedName);
      toast.success(getDownloadToastTitle(compression), {
        description: `${doc.suggestedName} · ${formatBytes(doc.sizeBytes)}`,
      });
    } catch (error) {
      if (!(error instanceof PdfBuildCancelledError)) {
        toast.error('Error al generar el PDF', {
          description: error instanceof Error ? error.message : 'Intenta nuevamente.',
        });
      }
    } finally {
      if (isMountedRef.current) {
        setActiveAction(null);
      }
    }
  }, [activeAction, ensureCurrentPdf, compression]);

  const handlePrintPdfAction = useCallback(async () => {
    if (activeAction !== null || imagesRef.current.length === 0) return;
    setActiveAction('print');
    try {
      const doc = await ensureCurrentPdf();
      await printPdfDocument(doc.bytes, doc.suggestedName);
    } catch (error) {
      if (!(error instanceof PdfBuildCancelledError)) {
        toast.error('No se pudo preparar la impresión', {
          description:
            error instanceof Error
              ? error.message
              : 'Usa Vista previa para abrir e imprimir el PDF.',
        });
      }
    } finally {
      if (isMountedRef.current) {
        setActiveAction(null);
      }
    }
  }, [activeAction, ensureCurrentPdf]);

  const handleFilenameBlur = useCallback(() => {
    setFilenameInput((current) => ensureExtension(current, '.pdf', 'Deber_Academico'));
  }, []);

  const isBusyExporting = activeAction !== null;
  const activeCompressionMeta =
    COMPRESSION_OPTIONS.find((opt) => opt.value === compression) ?? COMPRESSION_OPTIONS[0];
  const sizePrefix = hasExactCachedPdf ? '' : '~';

  return (
    <section
      aria-label="Imágenes a PDF"
      className={images.length > 0 ? 'pb-32 md:pb-10' : 'pb-10'}
    >
      {/* Hidden inputs powering the Mobile Bottom Action Bar */}
      <input
        ref={mobileGalleryInputRef}
        type="file"
        accept={IMAGE_ACCEPT}
        multiple
        onChange={handleMobileInputChange}
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
      />
      <input
        ref={mobileCameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        onChange={handleMobileInputChange}
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
      />

      {/* Compact Module Header */}
      <header className="mb-4 flex flex-col gap-1.5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-[22px] font-bold tracking-[-0.02em] text-[#F3F4F6] sm:text-2xl">
            Imágenes a PDF
          </h1>
          <p className="mt-0.5 text-[15px] text-[#B0B8C9]">
            Tus fotos en un PDF nítido, sin perder calidad.
          </p>
        </div>

        {images.length > 0 ? (
          <div className="font-mono-meta inline-flex shrink-0 items-center gap-2 self-start rounded-full border border-white/[0.08] bg-[#13151B] px-3 py-1 text-[13.5px] font-semibold text-[#B0B8C9] sm:self-auto">
            <span>
              {images.length} {images.length === 1 ? 'pág.' : 'págs.'}
            </span>
            <span aria-hidden="true" className="text-[#7E879B]">
              ·
            </span>
            <span>{formatBytes(totalOriginalBytes)}</span>
          </div>
        ) : null}
      </header>

      {/* Active Import / HEIC Conversion Progress Banner */}
      {ingestProgress ? (
        <div
          role="status"
          aria-live="polite"
          className="mb-5 flex items-center gap-3 rounded-[14px] border border-[#818CF8]/30 bg-[rgba(99,102,241,0.12)] px-4 py-3 text-sm text-[#F3F4F6]"
        >
          <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[#818CF8]" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium">{ingestProgress.label}</p>
            <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-white/[0.08]">
              <div
                className="h-full rounded-full bg-[#6366F1]"
                style={{
                  width: `${Math.max(
                    12,
                    Math.round((ingestProgress.current / Math.max(1, ingestProgress.total)) * 100),
                  )}%`,
                  transition: 'width 180ms var(--ease-out)',
                }}
              />
            </div>
          </div>
        </div>
      ) : null}

      {/* EMPTY STATE */}
      {images.length === 0 ? (
        <div className="space-y-4">
          <DropZone
            accept={IMAGE_ACCEPT}
            allowedExtensions={IMAGE_ALLOWED_EXTENSIONS}
            multiple
            disabled={ingestProgress !== null}
            title="Sube o arrastra tus fotos"
            subtitle="Galería o cámara · Orientación automática"
            hint="JPG · PNG · WEBP · HEIC"
            buttonLabel="Elegir fotos"
            cameraButtonLabel="Cámara"
            onFilesSelected={(files) => void handleFilesSelected(files)}
          />

          {/* Compact capability pills */}
          <div className="flex flex-wrap items-center justify-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.08] bg-[#13151B] px-3 py-1.5 text-[13px] font-medium text-[#B0B8C9]">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-[#34D399]" aria-hidden="true" />
              <span>Calidad original 100%</span>
            </span>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.08] bg-[#13151B] px-3 py-1.5 text-[13px] font-medium text-[#B0B8C9]">
              <Sparkles className="h-3.5 w-3.5 shrink-0 text-[#818CF8]" aria-hidden="true" />
              <span>Filtro escáner</span>
            </span>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.08] bg-[#13151B] px-3 py-1.5 text-[13px] font-medium text-[#B0B8C9]">
              <Layers className="h-3.5 w-3.5 shrink-0 text-[#B0B8C9]" aria-hidden="true" />
              <span>A4 automático</span>
            </span>
          </div>
        </div>
      ) : (
        /* WORKSPACE STATE */
        <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_344px]">
          {/* LEFT / MAIN COLUMN: Unified Action + Filter Toolbar & Page Grid */}
          <div className="min-w-0 space-y-3.5">
            <div
              onDragEnter={handleToolbarDragEnter}
              onDragOver={handleToolbarDragOver}
              onDragLeave={handleToolbarDragLeave}
              onDrop={handleToolbarDrop}
              className={`flex flex-col gap-2.5 rounded-[14px] border p-3 ${
                isToolbarFileDrag
                  ? 'border-[#6366F1] bg-[rgba(99,102,241,0.14)] shadow-[0_0_0_1px_rgba(99,102,241,0.35)]'
                  : 'border-white/[0.08] bg-[#13151B]'
              }`}
              style={{
                transition: 'border-color 160ms ease, background-color 160ms ease',
              }}
            >
              {/* Row 1: Add Photos + Camera + Clear */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={ingestProgress !== null || isBusyExporting}
                    onClick={() => mobileGalleryInputRef.current?.click()}
                    className="folio-interactive inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-[10px] px-3.5 text-[14px] font-semibold text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-[38px]"
                  >
                    <Plus className="h-4 w-4 text-[#818CF8]" aria-hidden="true" />
                    <span>Añadir fotos</span>
                  </button>

                  <button
                    type="button"
                    disabled={ingestProgress !== null || isBusyExporting}
                    onClick={() => mobileCameraInputRef.current?.click()}
                    className="folio-interactive inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-[10px] px-3.5 text-[14px] font-semibold text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-[38px]"
                  >
                    <Camera className="h-4 w-4 text-[#B0B8C9]" aria-hidden="true" />
                    <span>Cámara</span>
                  </button>

                  <span className="hidden text-[13px] text-[#7E879B] sm:inline">
                    {isToolbarFileDrag ? 'Suelta para añadir' : 'o arrastra aquí'}
                  </span>
                </div>

                <button
                  type="button"
                  disabled={isBusyExporting}
                  onClick={handleClearAll}
                  className="folio-pressable inline-flex min-h-[44px] items-center gap-1.5 rounded-[10px] border border-white/[0.08] bg-[#1A1D26] px-3 text-[13.5px] font-medium text-[#B0B8C9] hover:border-[#F87171]/35 hover:bg-[#F87171]/10 hover:text-[#F87171] disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-[38px]"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Vaciar</span>
                </button>
              </div>

              {/* Row 2: Global Scanner Filter */}
              <div className="flex flex-col gap-2 border-t border-white/[0.06] pt-2.5 sm:flex-row sm:items-center">
                <div className="flex items-center gap-1.5 sm:shrink-0">
                  <Sparkles className="h-3.5 w-3.5 text-[#818CF8]" aria-hidden="true" />
                  <span className="text-[13.5px] font-semibold text-[#B0B8C9]">
                    Filtro:
                  </span>
                </div>

                <div
                  role="group"
                  aria-label="Seleccionar filtro para aplicar a todas las páginas"
                  className="grid flex-1 grid-cols-3 gap-1 rounded-[10px] border border-white/[0.08] bg-[#0E1016] p-1"
                >
                  {GLOBAL_FILTER_OPTIONS.map((opt) => {
                    const selected = globalFilter === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => setGlobalFilter(opt.value)}
                        className={`folio-pressable flex min-h-[44px] items-center justify-center rounded-[7px] px-2 text-[13.5px] font-semibold sm:min-h-[36px] ${
                          selected
                            ? 'bg-[#222633] text-[#F3F4F6] ring-1 ring-white/[0.12]'
                            : 'text-[#B0B8C9] hover:text-[#F3F4F6]'
                        }`}
                      >
                        <span className="truncate">{opt.label}</span>
                      </button>
                    );
                  })}
                </div>

                <button
                  type="button"
                  disabled={hasProcessingFilter || isBusyExporting}
                  onClick={() => void handleApplyFilterToAll()}
                  className="folio-interactive inline-flex min-h-[44px] shrink-0 items-center justify-center gap-1.5 rounded-[10px] px-3.5 text-[13.5px] font-semibold text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-[40px]"
                >
                  <Check className="h-4 w-4 text-[#818CF8]" aria-hidden="true" />
                  <span>Aplicar a todas</span>
                </button>
              </div>
            </div>

            {/* Responsive Page Card Grid */}
            <div
              ref={gridRef}
              className="grid grid-cols-1 gap-3.5 sm:grid-cols-2"
            >
              {images.map((item, index) => (
                <ImageCard
                  key={item.id}
                  item={item}
                  index={index}
                  totalCount={images.length}
                  isDragging={draggingId === item.id}
                  dropPosition={dropTarget?.id === item.id ? dropTarget.position : null}
                  onRotate={handleRotateCard}
                  onChangeFilter={handleChangeCardFilter}
                  onRemove={handleRemoveCard}
                  onMoveUp={handleMoveUp}
                  onMoveDown={handleMoveDown}
                  onDragStart={handleCardDragStart}
                  onDragOver={handleCardDragOver}
                  onDragLeave={handleCardDragLeave}
                  onDrop={handleCardDrop}
                  onDragEnd={handleCardDragEnd}
                />
              ))}
            </div>
          </div>

          {/* RIGHT SIDEBAR (sticky on lg+, compact so full actions stay above fold at 1280×800) */}
          <aside
            aria-label="Configuración y exportación del PDF"
            className="flex flex-col gap-3.5 rounded-2xl border border-white/[0.08] bg-[#13151B] p-4 shadow-[0_12px_32px_rgba(10,11,14,0.38)] lg:sticky lg:top-20"
          >
            {/* Compact Single-Row Real PDF Size Header */}
            <div className="flex items-center justify-between gap-3 rounded-[12px] border border-white/[0.08] bg-[#0E1016] px-3.5 py-2.5">
              <div className="min-w-0">
                <span className="block text-[13.5px] font-semibold text-[#B0B8C9]">
                  Peso del PDF
                </span>
                <span
                  aria-live="polite"
                  className="font-mono-meta mt-0.5 inline-flex items-center gap-1.5 text-[12px] font-medium text-[#B0B8C9]"
                >
                  {isAutoBuilding ? (
                    <>
                      <Loader2 className="h-3 w-3 animate-spin text-[#818CF8]" aria-hidden="true" />
                      <span>Calculando…</span>
                    </>
                  ) : hasExactCachedPdf ? (
                    <>
                      <span
                        aria-hidden="true"
                        className="h-1.5 w-1.5 rounded-full bg-[#34D399]"
                      />
                      <span className="text-[#34D399]">Real</span>
                    </>
                  ) : (
                    <span>Estimado</span>
                  )}
                </span>
              </div>

              <div className="flex items-center gap-2">
                {savingsPercent !== null ? (
                  <span className="font-mono-meta rounded-full border border-[#34D399]/30 bg-[#34D399]/12 px-2 py-0.5 text-[12px] font-semibold text-[#34D399]">
                    −{savingsPercent}%
                  </span>
                ) : null}
                <p
                  data-testid="pdf-size-readout"
                  className="font-mono-meta text-xl font-bold tracking-[-0.02em] text-[#F3F4F6]"
                >
                  {sizePrefix}
                  {formatBytes(displayPdfBytes)}
                </p>
              </div>
            </div>

            {/* 3 Compression Levels (Compact 1-line subtitles) */}
            <fieldset className="space-y-1.5">
              <legend className="text-[13.5px] font-semibold text-[#B0B8C9]">
                Calidad
              </legend>
              <div role="radiogroup" aria-label="Nivel de compresión" className="space-y-1.5">
                {COMPRESSION_OPTIONS.map((option) => {
                  const selected = compression === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => setCompression(option.value)}
                      className={`folio-pressable flex w-full flex-col gap-0.5 rounded-[11px] border px-3 py-2.5 text-left ${
                        selected
                          ? 'border-[#6366F1] bg-[rgba(99,102,241,0.13)]'
                          : 'border-white/[0.08] bg-[#1A1D26] hover:border-white/[0.16] hover:bg-[#222633]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex items-center gap-2 text-[14.5px] font-semibold text-[#F3F4F6]">
                          <span
                            aria-hidden="true"
                            className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                              selected
                                ? 'border-[#818CF8] bg-[#6366F1]'
                                : 'border-white/[0.22] bg-[#13151B]'
                            }`}
                          >
                            {selected ? (
                              <span className="h-1.5 w-1.5 rounded-full bg-[#F3F4F6]" />
                            ) : null}
                          </span>
                          <span>{option.title}</span>
                        </span>

                        <span
                          className={`rounded-full px-2 py-0.5 text-[12px] font-semibold ${
                            selected
                              ? 'bg-[#6366F1]/25 text-[#C7D2FE]'
                              : 'bg-white/[0.07] text-[#B0B8C9]'
                          }`}
                        >
                          {option.badge}
                        </span>
                      </div>

                      <p className="pl-6 text-[12.5px] text-[#B0B8C9]">
                        {option.description}
                      </p>
                    </button>
                  );
                })}
              </div>
            </fieldset>

            {/* Page Structure Toggle */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[13.5px] font-semibold text-[#B0B8C9]">
                  Página
                </span>
                <span className="font-mono-meta text-[12.5px] font-medium text-[#7E879B]">
                  1 foto = 1 pág.
                </span>
              </div>

              <div
                role="group"
                aria-label="Modo de tamaño de página"
                className="grid grid-cols-2 gap-1 rounded-[10px] border border-white/[0.08] bg-[#0E1016] p-1"
              >
                <button
                  type="button"
                  aria-pressed={pageSizeMode === 'a4-auto'}
                  title="A4 vertical u horizontal según cada foto"
                  onClick={() => setPageSizeMode('a4-auto')}
                  className={`folio-pressable flex min-h-[44px] items-center justify-center rounded-[7px] px-2.5 text-[13.5px] font-semibold sm:min-h-[36px] ${
                    pageSizeMode === 'a4-auto'
                      ? 'bg-[#222633] text-[#F3F4F6] ring-1 ring-white/[0.12]'
                      : 'text-[#B0B8C9] hover:text-[#F3F4F6]'
                  }`}
                >
                  A4 Auto
                </button>
                <button
                  type="button"
                  aria-pressed={pageSizeMode === 'original-size'}
                  title="Tamaño exacto de cada foto sin márgenes"
                  onClick={() => setPageSizeMode('original-size')}
                  className={`folio-pressable flex min-h-[44px] items-center justify-center rounded-[7px] px-2.5 text-[13.5px] font-semibold sm:min-h-[36px] ${
                    pageSizeMode === 'original-size'
                      ? 'bg-[#222633] text-[#F3F4F6] ring-1 ring-white/[0.12]'
                      : 'text-[#B0B8C9] hover:text-[#F3F4F6]'
                  }`}
                >
                  Tamaño original
                </button>
              </div>
            </div>

            {/* Editable Filename Field */}
            <div className="space-y-1.5">
              <label
                htmlFor="folio-images-pdf-filename"
                className="flex items-center gap-1.5 text-[13.5px] font-semibold text-[#B0B8C9]"
              >
                <FileText className="h-3.5 w-3.5 text-[#818CF8]" aria-hidden="true" />
                <span>Archivo</span>
              </label>

              <input
                id="folio-images-pdf-filename"
                type="text"
                value={filenameInput}
                onChange={(event) => setFilenameInput(event.target.value)}
                onBlur={handleFilenameBlur}
                placeholder={DEFAULT_FILENAME}
                autoComplete="off"
                spellCheck={false}
                enterKeyHint="done"
                className="w-full min-h-[44px] rounded-[10px] border border-white/[0.10] bg-[#0E1016] px-3.5 text-[16px] font-medium text-[#F3F4F6] placeholder:text-[#7E879B] focus:border-[#818CF8] focus:outline-none sm:min-h-[42px] sm:text-[14.5px]"
              />
            </div>

            {/* Export Progress Indicator */}
            {exportProgress ? (
              <div
                role="status"
                aria-live="polite"
                className="font-mono-meta flex items-center justify-between gap-2 rounded-[10px] border border-[#818CF8]/25 bg-[rgba(99,102,241,0.10)] px-3 py-2 text-[13px] font-medium text-[#C7D2FE]"
              >
                <span>Procesando…</span>
                <span>
                  {exportProgress.current} / {exportProgress.total}
                </span>
              </div>
            ) : null}

            {/* Primary & Secondary Actions */}
            <div className="flex flex-col gap-2 pt-0.5">
              <button
                type="button"
                disabled={isBusyExporting || hasProcessingFilter}
                onClick={() => void handleDownloadPdfAction()}
                className="folio-accent-btn inline-flex min-h-[46px] w-full items-center justify-center gap-2 rounded-[10px] px-4 text-[15px] font-bold shadow-[0_6px_18px_rgba(99,102,241,0.28)] disabled:cursor-not-allowed disabled:opacity-55"
              >
                {activeAction === 'download' ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Download className="h-4 w-4" aria-hidden="true" />
                )}
                <span>
                  {activeAction === 'download' ? 'Generando PDF…' : 'Descargar PDF'}
                </span>
              </button>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={isBusyExporting || hasProcessingFilter}
                  onClick={() => void handleOpenPreviewAction()}
                  className="folio-interactive inline-flex min-h-[44px] items-center justify-center gap-2 rounded-[10px] px-3 text-[14px] font-semibold text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-55"
                >
                  {activeAction === 'preview' ? (
                    <Loader2 className="h-4 w-4 animate-spin text-[#818CF8]" aria-hidden="true" />
                  ) : (
                    <Eye className="h-4 w-4 text-[#818CF8]" aria-hidden="true" />
                  )}
                  <span>Vista previa</span>
                </button>

                <button
                  type="button"
                  disabled={isBusyExporting || hasProcessingFilter}
                  onClick={() => void handlePrintPdfAction()}
                  className="folio-interactive inline-flex min-h-[44px] items-center justify-center gap-2 rounded-[10px] px-3 text-[14px] font-semibold text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-55"
                >
                  {activeAction === 'print' ? (
                    <Loader2 className="h-4 w-4 animate-spin text-[#B0B8C9]" aria-hidden="true" />
                  ) : (
                    <Printer className="h-4 w-4 text-[#B0B8C9]" aria-hidden="true" />
                  )}
                  <span>Imprimir</span>
                </button>
              </div>
            </div>
          </aside>
        </div>
      )}

      {/* MOBILE BOTTOM ACTION BAR */}
      {images.length > 0 ? (
        <div
          data-folio-chrome="true"
          className="safe-bottom-bar fixed inset-x-0 bottom-0 z-30 border-t border-white/[0.08] bg-[#13151B]/95 px-3.5 pt-2.5 backdrop-blur-md md:hidden"
        >
          {/* Compact Real PDF Size Badge Row */}
          <div className="font-mono-meta mb-2 flex items-center justify-between gap-2 text-[12.5px] font-medium text-[#B0B8C9]">
            <span>
              {images.length} {images.length === 1 ? 'pág.' : 'págs.'} ·{' '}
              {activeCompressionMeta.shortLabel}
            </span>
            <span className="inline-flex items-center gap-1.5 font-semibold text-[#F3F4F6]">
              {isAutoBuilding ? (
                <Loader2 className="h-3 w-3 animate-spin text-[#818CF8]" aria-hidden="true" />
              ) : hasExactCachedPdf ? (
                <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[#34D399]" />
              ) : null}
              <span>
                {sizePrefix}
                {formatBytes(displayPdfBytes)}
              </span>
            </span>
          </div>

          {/* Thumb-Zone Controls (>= 44×44px) */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={ingestProgress !== null || isBusyExporting}
              onClick={() => mobileGalleryInputRef.current?.click()}
              className="folio-interactive inline-flex min-h-[44px] shrink-0 items-center justify-center gap-1.5 rounded-[10px] px-3 text-[13.5px] font-semibold text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Plus className="h-4 w-4 text-[#818CF8]" aria-hidden="true" />
              <span>Añadir</span>
            </button>

            <button
              type="button"
              disabled={ingestProgress !== null || isBusyExporting}
              onClick={() => mobileCameraInputRef.current?.click()}
              aria-label="Tomar foto con cámara"
              title="Tomar foto"
              className="folio-interactive inline-flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded-[10px] text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Camera className="h-4 w-4 text-[#B0B8C9]" aria-hidden="true" />
            </button>

            <button
              type="button"
              disabled={isBusyExporting || hasProcessingFilter}
              onClick={() => void handleOpenPreviewAction()}
              className="folio-accent-btn inline-flex min-h-[44px] min-w-0 flex-1 items-center justify-center gap-2 rounded-[10px] px-3.5 text-[14.5px] font-semibold disabled:cursor-not-allowed disabled:opacity-55"
            >
              {activeAction === 'preview' ? (
                <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
              ) : (
                <Eye className="h-4 w-4 shrink-0" aria-hidden="true" />
              )}
              <span className="truncate">Vista previa</span>
            </button>

            <button
              type="button"
              disabled={isBusyExporting || hasProcessingFilter}
              onClick={() => void handleDownloadPdfAction()}
              aria-label="Descargar PDF"
              title="Descargar PDF"
              className="folio-interactive inline-flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded-[10px] text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {activeAction === 'download' ? (
                <Loader2 className="h-4 w-4 animate-spin text-[#818CF8]" aria-hidden="true" />
              ) : (
                <Download className="h-4 w-4 text-[#818CF8]" aria-hidden="true" />
              )}
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
