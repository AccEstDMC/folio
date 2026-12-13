import { useEffect, useRef, useState, type DragEvent } from 'react';
import {
  ArrowDown,
  ArrowUp,
  GripVertical,
  Loader2,
  RotateCw,
  Trash2,
} from 'lucide-react';
import type { ImageItem, ScannerFilter } from '../types/app';
import { getEffectiveDimensions } from '../lib/exif';
import { formatBytes, formatDimensions } from '../lib/format';

export type DropPosition = 'before' | 'after' | null;

export interface ImageCardProps {
  item: ImageItem;
  index: number;
  totalCount: number;
  isDragging: boolean;
  dropPosition: DropPosition;
  onRotate: (id: string) => void;
  onChangeFilter: (id: string, filter: ScannerFilter) => void;
  onRemove: (id: string) => void;
  onMoveUp: (index: number) => void;
  onMoveDown: (index: number) => void;
  onDragStart: (id: string, event: DragEvent<HTMLElement>) => void;
  onDragOver: (id: string, event: DragEvent<HTMLElement>) => void;
  onDragLeave: (id: string) => void;
  onDrop: (id: string, event: DragEvent<HTMLElement>) => void;
  onDragEnd: () => void;
}

const FILTER_OPTIONS: ReadonlyArray<{
  value: ScannerFilter;
  shortLabel: string;
  fullLabel: string;
}> = [
  { value: 'original', shortLabel: 'Original', fullLabel: 'Original' },
  { value: 'crisp-color', shortLabel: 'Nítido', fullLabel: 'Documento Nítido' },
  { value: 'scanner-bw', shortLabel: 'B/N', fullLabel: 'Escáner B/N' },
];

export function ImageCard({
  item,
  index,
  totalCount,
  isDragging,
  dropPosition,
  onRotate,
  onChangeFilter,
  onRemove,
  onMoveUp,
  onMoveDown,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragEnd,
}: ImageCardProps) {
  // Track monotonic clockwise rotation angle so 270° -> 0° animates +90° clockwise instead of spinning backwards
  const [visualAngle, setVisualAngle] = useState<number>(item.rotation);
  const prevRotationRef = useRef<number>(item.rotation);

  useEffect(() => {
    const prev = prevRotationRef.current;
    const next = item.rotation;
    if (prev !== next) {
      const delta = (next - prev + 360) % 360;
      setVisualAngle((current) => current + delta);
      prevRotationRef.current = next;
    }
  }, [item.rotation]);

  const effectiveDims = getEffectiveDimensions(item.width, item.height, item.rotation);
  const previewSrc = item.filteredUrl ?? item.originalUrl;
  const isFirst = index === 0;
  const isLast = index === totalCount - 1;
  const isQuarterTurn = item.rotation === 90 || item.rotation === 270;

  return (
    <article
      data-image-card-id={item.id}
      data-active-filter={item.filter}
      draggable={!item.isProcessingFilter}
      onDragStart={(event) => onDragStart(item.id, event)}
      onDragOver={(event) => onDragOver(item.id, event)}
      onDragLeave={() => onDragLeave(item.id)}
      onDrop={(event) => onDrop(item.id, event)}
      onDragEnd={onDragEnd}
      aria-label={`Página ${index + 1}: ${item.name}`}
      className={`group relative flex flex-col overflow-hidden rounded-[14px] border bg-[#1A1D26] shadow-[0_6px_20px_rgba(10,11,14,0.34)] ${
        isDragging
          ? 'border-[#6366F1]/50 opacity-50 scale-[0.985]'
          : dropPosition
            ? 'border-[#818CF8]/80 ring-2 ring-[#6366F1]/50'
            : 'border-white/[0.08]'
      }`}
      style={{
        transition:
          'transform 180ms var(--ease-out), opacity 160ms ease, border-color 160ms ease, box-shadow 160ms ease',
      }}
    >
      {/* Clear drag-and-drop insertion indicator line */}
      {dropPosition === 'before' ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-3 top-0 z-20 h-[2.5px] rounded-full bg-[#818CF8]"
        />
      ) : null}
      {dropPosition === 'after' ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-3 bottom-0 z-20 h-[2.5px] rounded-full bg-[#818CF8]"
        />
      ) : null}

      {/* Compact Document Preview Stage (#0E1016 canvas framing white homework sheet) */}
      <div className="relative flex aspect-[4/3] w-full items-center justify-center overflow-hidden border-b border-white/[0.06] bg-[#0E1016] p-3">
        {/* Page Number Badge */}
        <div className="font-mono-meta pointer-events-none absolute left-2.5 top-2.5 z-10 inline-flex items-center gap-1.5 rounded-md border border-white/[0.10] bg-[#13151B]/92 px-2.5 py-1 text-[12.5px] font-semibold text-[#F3F4F6] backdrop-blur-sm">
          <span>Pág. {index + 1}</span>
          {item.rotation !== 0 ? (
            <span className="text-[#818CF8]">· {item.rotation}°</span>
          ) : null}
        </div>

        {/* Desktop Drag Grip Hint */}
        <div
          aria-hidden="true"
          title="Arrastra la tarjeta para reordenar"
          className="pointer-events-none absolute right-2.5 top-2.5 z-10 hidden h-7 w-7 items-center justify-center rounded-md border border-white/[0.08] bg-[#13151B]/85 text-[#B0B8C9] backdrop-blur-sm sm:flex"
        >
          <GripVertical className="h-3.5 w-3.5" />
        </div>

        {/* White Sheet Image Frame — bounded width on 90°/270° rotation guarantees zero clipping */}
        <div className="relative flex h-full w-full items-center justify-center">
          <img
            src={previewSrc}
            alt={`Vista previa de página ${index + 1} (${item.name})`}
            draggable={false}
            loading="lazy"
            decoding="async"
            className="max-h-full rounded-[4px] bg-white object-contain shadow-[0_10px_24px_rgba(10,11,14,0.58)] ring-1 ring-white/[0.16]"
            style={{
              maxWidth: isQuarterTurn ? '74%' : '100%',
              transform: `rotate(${visualAngle}deg)`,
              transition: 'transform 220ms var(--ease-out)',
            }}
          />
        </div>

        {/* Non-blocking Filter Processing Pill */}
        {item.isProcessingFilter ? (
          <div
            role="status"
            aria-live="polite"
            className="absolute inset-0 z-10 flex items-center justify-center bg-[#0A0B0E]/45 backdrop-blur-[2px]"
          >
            <span className="inline-flex items-center gap-2 rounded-full border border-white/[0.12] bg-[#13151B]/95 px-3 py-1.5 text-[13px] font-semibold text-[#F3F4F6] shadow-[0_8px_20px_rgba(10,11,14,0.45)]">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[#818CF8]" aria-hidden="true" />
              <span>Aplicando…</span>
            </span>
          </div>
        ) : null}
      </div>

      {/* Card Body: Compact Filename + Resolution, Filter Switcher & Touch-Safe Controls */}
      <div className="flex min-w-0 flex-1 flex-col gap-2.5 p-3">
        {/* Single Clean Metadata Line */}
        <div className="flex items-baseline justify-between gap-2">
          <p
            className="min-w-0 truncate text-[14.5px] font-semibold text-[#F3F4F6]"
            title={`${item.name} · ${formatBytes(item.sizeBytes)}`}
          >
            {item.name}
          </p>
          <div className="font-mono-meta flex shrink-0 items-center gap-1.5 text-[12.5px] font-medium text-[#B0B8C9]">
            <span>{formatDimensions(effectiveDims.width, effectiveDims.height).replace(' px', '')}</span>
            {item.wasHeic ? (
              <span className="rounded bg-white/[0.07] px-1.5 py-0.5 text-[11px] font-semibold text-[#B0B8C9]">
                HEIC
              </span>
            ) : null}
            {item.exifCorrected ? (
              <span
                title="Orientación EXIF corregida automáticamente"
                className="rounded bg-white/[0.07] px-1.5 py-0.5 text-[11px] font-semibold text-[#B0B8C9]"
              >
                EXIF
              </span>
            ) : null}
          </div>
        </div>

        {/* Inline 3-State Scanner Filter Selector */}
        <div
          role="group"
          aria-label={`Filtro de escáner para página ${index + 1}`}
          className="grid grid-cols-3 gap-1 rounded-[10px] border border-white/[0.08] bg-[#13151B] p-1"
        >
          {FILTER_OPTIONS.map((opt) => {
            const isActive = item.filter === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                draggable={false}
                disabled={item.isProcessingFilter}
                aria-pressed={isActive}
                aria-label={`Aplicar filtro ${opt.fullLabel} a página ${index + 1}`}
                onClick={() => onChangeFilter(item.id, opt.value)}
                className={`folio-pressable flex min-h-[44px] min-w-0 items-center justify-center rounded-[7px] px-1.5 text-[13.5px] font-semibold sm:min-h-[36px] ${
                  isActive
                    ? 'bg-[#6366F1] text-[#F3F4F6] shadow-[0_1px_2px_rgba(10,11,14,0.35)]'
                    : 'text-[#B0B8C9] hover:text-[#F3F4F6]'
                } disabled:cursor-not-allowed disabled:opacity-55`}
              >
                <span className="whitespace-nowrap">{opt.shortLabel}</span>
              </button>
            );
          })}
        </div>

        {/* Control Bar: Mobile/Keyboard Reorder + Rotate 90° + Delete (all >=44×44px) */}
        <div className="mt-auto flex min-w-0 items-center justify-between gap-1.5 pt-0.5">
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              draggable={false}
              disabled={isFirst}
              onClick={() => onMoveUp(index)}
              aria-label={`Subir página ${index + 1}`}
              title="Mover antes"
              className="folio-interactive inline-flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded-[10px] text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-35"
            >
              <ArrowUp className="h-4 w-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              draggable={false}
              disabled={isLast}
              onClick={() => onMoveDown(index)}
              aria-label={`Bajar página ${index + 1}`}
              title="Mover después"
              className="folio-interactive inline-flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded-[10px] text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-35"
            >
              <ArrowDown className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              draggable={false}
              onClick={() => onRotate(item.id)}
              aria-label={`Rotar página ${index + 1} 90 grados`}
              title="Rotar 90°"
              className="folio-interactive inline-flex min-h-[44px] shrink-0 items-center justify-center gap-1.5 rounded-[10px] px-3 text-[13.5px] font-semibold text-[#F3F4F6]"
            >
              <RotateCw className="h-4 w-4 shrink-0 text-[#818CF8]" aria-hidden="true" />
              <span>Rotar</span>
            </button>

            <button
              type="button"
              draggable={false}
              onClick={() => onRemove(item.id)}
              aria-label={`Eliminar página ${index + 1}`}
              title="Eliminar página"
              className="folio-pressable inline-flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded-[10px] border border-white/[0.08] bg-[#13151B] text-[#B0B8C9] active:bg-[#F87171]/15 active:text-[#F87171] hover:border-[#F87171]/35 hover:bg-[#F87171]/12 hover:text-[#F87171]"
            >
              <Trash2 className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>
    </article>
  );
}
