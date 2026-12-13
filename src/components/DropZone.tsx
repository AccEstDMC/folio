import { useId, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import { Camera, FileUp, Plus, Upload } from 'lucide-react';
import { toast } from 'sonner';

export interface DropZoneProps {
  accept: string;
  allowedExtensions: string[];
  multiple?: boolean;
  title: string;
  subtitle: string;
  hint?: string;
  buttonLabel: string;
  cameraButtonLabel?: string;
  compact?: boolean;
  disabled?: boolean;
  onFilesSelected: (files: File[]) => void;
}

function normalizeExtension(ext: string): string {
  const trimmed = ext.trim().toLowerCase();
  if (!trimmed) return '';
  return trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
}

function getFileExtension(filename: string): string {
  const dotIndex = filename.lastIndexOf('.');
  if (dotIndex <= 0 || dotIndex === filename.length - 1) {
    return '';
  }
  return filename.slice(dotIndex).toLowerCase();
}

function matchesAcceptMime(file: File, accept: string): boolean {
  if (!file.type) return false;
  const fileMime = file.type.toLowerCase();
  const tokens = accept
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);

  for (const token of tokens) {
    if (token.startsWith('.')) continue;
    if (token === '*/*' || token === fileMime) return true;
    if (token.endsWith('/*')) {
      const prefix = token.slice(0, -1);
      if (fileMime.startsWith(prefix)) return true;
    }
  }
  return false;
}

export function DropZone({
  accept,
  allowedExtensions,
  multiple = false,
  title,
  subtitle,
  hint,
  buttonLabel,
  cameraButtonLabel,
  compact = false,
  disabled = false,
  onFilesSelected,
}: DropZoneProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const [isDragging, setIsDragging] = useState(false);

  const regionId = useId();
  const titleId = `${regionId}-title`;
  const descId = `${regionId}-desc`;

  const normalizedAllowed = allowedExtensions
    .map(normalizeExtension)
    .filter(Boolean);

  const formatAllowedSummary = (): string =>
    normalizedAllowed.map((ext) => ext.replace(/^\./, '').toUpperCase()).join(', ');

  const processFileList = (rawFiles: File[]) => {
    if (disabled || rawFiles.length === 0) return;

    const validFiles: File[] = [];
    const rejectedFiles: File[] = [];

    for (const file of rawFiles) {
      const ext = getFileExtension(file.name);
      const isExtAllowed =
        normalizedAllowed.length === 0 || (ext !== '' && normalizedAllowed.includes(ext));
      const isCameraOrNamelessAllowed = ext === '' && matchesAcceptMime(file, accept);

      if (isExtAllowed || isCameraOrNamelessAllowed) {
        validFiles.push(file);
      } else {
        rejectedFiles.push(file);
      }
    }

    if (rejectedFiles.length > 0) {
      const previewNames = rejectedFiles
        .slice(0, 3)
        .map((file) => file.name || 'archivo sin nombre')
        .join(', ');
      const extraCount = rejectedFiles.length > 3 ? ` y ${rejectedFiles.length - 3} más` : '';
      const allowedText = formatAllowedSummary();

      toast.error(
        rejectedFiles.length === 1
          ? 'Formato de archivo no compatible'
          : `${rejectedFiles.length} archivos no compatibles`,
        {
          description: `${previewNames}${extraCount}.${allowedText ? ` Admitidos: ${allowedText}.` : ''}`,
        },
      );
    }

    if (validFiles.length === 0) return;

    if (!multiple && validFiles.length > 1) {
      toast.info('Se cargó solo el primer archivo', {
        description: `Este módulo procesa un documento a la vez: ${validFiles[0].name}`,
      });
      onFilesSelected([validFiles[0]]);
      return;
    }

    onFilesSelected(validFiles);
  };

  const handleInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files ? Array.from(event.target.files) : [];
    event.target.value = '';
    processFileList(files);
  };

  const openFilePicker = () => {
    if (disabled) return;
    fileInputRef.current?.click();
  };

  const openCameraPicker = () => {
    if (disabled) return;
    cameraInputRef.current?.click();
  };

  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (disabled) return;
    dragDepthRef.current += 1;
    setIsDragging(true);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (disabled) {
      event.dataTransfer.dropEffect = 'none';
      return;
    }
    event.dataTransfer.dropEffect = 'copy';
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (disabled) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragging(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = 0;
    setIsDragging(false);
    if (disabled) return;

    const files = event.dataTransfer.files ? Array.from(event.dataTransfer.files) : [];
    processFileList(files);
  };

  const handleSurfaceClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (disabled) return;
    const target = event.target as HTMLElement;
    if (target.closest('button')) return;
    openFilePicker();
  };

  const surfaceStateClasses = isDragging
    ? 'border-[#6366F1] bg-[rgba(99,102,241,0.14)] shadow-[0_0_0_1px_rgba(99,102,241,0.35)]'
    : 'border-white/[0.12] bg-[#13151B]';

  if (compact) {
    return (
      <div
        role="region"
        aria-labelledby={titleId}
        aria-describedby={descId}
        data-disabled={disabled ? 'true' : 'false'}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        onClick={handleSurfaceClick}
        className={`folio-dropzone-surface relative flex flex-col gap-2.5 rounded-[14px] border border-dashed px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between ${surfaceStateClasses} ${
          disabled ? 'cursor-not-allowed opacity-55' : 'cursor-pointer'
        }`}
        style={{
          transition:
            'border-color 160ms ease, background-color 160ms ease, box-shadow 160ms ease',
        }}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept={accept}
          multiple={multiple}
          disabled={disabled}
          onChange={handleInputChange}
          className="sr-only"
          tabIndex={-1}
          aria-hidden="true"
        />
        {cameraButtonLabel ? (
          <input
            ref={cameraInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            disabled={disabled}
            onChange={handleInputChange}
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
          />
        ) : null}

        <div className="flex min-w-0 items-center gap-3">
          <div
            className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] border ${
              isDragging
                ? 'border-[#818CF8]/50 bg-[#6366F1]/25 text-[#F3F4F6]'
                : 'border-white/[0.08] bg-[#1A1D26] text-[#9CA3AF]'
            }`}
            style={{
              transition:
                'background-color 160ms ease, border-color 160ms ease, color 160ms ease, transform 180ms var(--ease-out)',
              transform: isDragging ? 'scale(1.04)' : 'scale(1)',
            }}
          >
            {isDragging ? <FileUp className="h-5 w-5" /> : <Plus className="h-5 w-5" />}
          </div>

          <div className="min-w-0">
            <p
              id={titleId}
              className="truncate text-[15px] font-semibold text-[#F3F4F6]"
            >
              {isDragging ? 'Suelta los archivos para añadirlos' : title}
            </p>
            <p
              id={descId}
              className="truncate text-[13px] text-[#B0B8C9]"
            >
              {hint || subtitle}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={disabled}
            onClick={openFilePicker}
            className="folio-interactive inline-flex min-h-[44px] items-center justify-center gap-2 rounded-[10px] px-3.5 text-[14px] font-semibold text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Upload className="h-4 w-4 text-[#818CF8]" />
            <span>{buttonLabel}</span>
          </button>

          {cameraButtonLabel ? (
            <button
              type="button"
              disabled={disabled}
              onClick={openCameraPicker}
              className="folio-interactive inline-flex min-h-[44px] items-center justify-center gap-2 rounded-[10px] px-3.5 text-[14px] font-semibold text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Camera className="h-4 w-4 text-[#B0B8C9]" />
              <span>{cameraButtonLabel}</span>
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div
      role="region"
      aria-labelledby={titleId}
      aria-describedby={descId}
      data-disabled={disabled ? 'true' : 'false'}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onClick={handleSurfaceClick}
      className={`folio-dropzone-surface relative flex flex-col items-center justify-center rounded-2xl border border-dashed px-6 py-8 text-center sm:px-10 sm:py-11 ${surfaceStateClasses} ${
        disabled ? 'cursor-not-allowed opacity-55' : 'cursor-pointer'
      }`}
      style={{
        transition:
          'border-color 160ms ease, background-color 160ms ease, box-shadow 160ms ease',
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept={accept}
        multiple={multiple}
        disabled={disabled}
        onChange={handleInputChange}
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
      />
      {cameraButtonLabel ? (
        <input
          ref={cameraInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          disabled={disabled}
          onChange={handleInputChange}
          className="sr-only"
          tabIndex={-1}
          aria-hidden="true"
        />
      ) : null}

      <div
        className={`mb-5 flex h-14 w-14 items-center justify-center rounded-2xl border ${
          isDragging
            ? 'border-[#818CF8]/50 bg-[#6366F1]/25 text-[#F3F4F6]'
            : 'border-white/[0.08] bg-[#1A1D26] text-[#818CF8]'
        }`}
        style={{
          transition:
            'background-color 160ms ease, border-color 160ms ease, color 160ms ease, transform 180ms var(--ease-out)',
          transform: isDragging ? 'translateY(-2px) scale(1.04)' : 'translateY(0) scale(1)',
        }}
      >
        {isDragging ? (
          <FileUp className="h-6 w-6" aria-hidden="true" />
        ) : (
          <Upload className="h-6 w-6" aria-hidden="true" />
        )}
      </div>

      <h2
        id={titleId}
        className="max-w-md text-balance text-xl font-bold tracking-[-0.02em] text-[#F3F4F6] sm:text-[22px]"
      >
        {isDragging ? 'Suelta aquí para cargar' : title}
      </h2>

      <p
        id={descId}
        className="mt-1.5 max-w-md text-pretty text-[15px] leading-snug text-[#B0B8C9]"
      >
        {subtitle}
      </p>

      <div className="mt-5 flex w-full flex-col items-stretch justify-center gap-2.5 sm:w-auto sm:flex-row sm:items-center">
        <button
          type="button"
          disabled={disabled}
          onClick={openFilePicker}
          className="folio-accent-btn inline-flex min-h-[46px] items-center justify-center gap-2 rounded-[10px] px-5 py-2.5 text-[15px] font-semibold shadow-[0_1px_2px_rgba(10,11,14,0.36)] disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Upload className="h-4 w-4" aria-hidden="true" />
          <span>{buttonLabel}</span>
        </button>

        {cameraButtonLabel ? (
          <button
            type="button"
            disabled={disabled}
            onClick={openCameraPicker}
            className="folio-interactive inline-flex min-h-[46px] items-center justify-center gap-2 rounded-[10px] px-5 py-2.5 text-[15px] font-semibold text-[#F3F4F6] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Camera className="h-4 w-4 text-[#B0B8C9]" aria-hidden="true" />
            <span>{cameraButtonLabel}</span>
          </button>
        ) : null}
      </div>

      {hint ? (
        <p className="font-mono-meta mt-4 text-[13px] font-medium text-[#7E879B]">{hint}</p>
      ) : null}
    </div>
  );
}
