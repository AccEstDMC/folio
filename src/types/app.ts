/**
 * Shared types and cross-module contracts for Folio.
 * Imported by images-to-pdf, word-to-pdf, pdf-to-word, and the UI shell.
 */

export type ModuleId = 'images-to-pdf' | 'word-to-pdf' | 'pdf-to-word';

export type ScannerFilter = 'original' | 'crisp-color' | 'scanner-bw';

export type CompressionLevel = 'lossless' | 'balanced' | 'light';

export type PageSizeMode = 'a4-auto' | 'original-size';

export type RotationDegrees = 0 | 90 | 180 | 270;

export interface ImageItem {
  id: string;
  file: File;
  name: string;
  mimeType: string;
  sizeBytes: number;
  width: number;
  height: number;
  rotation: RotationDegrees;
  filter: ScannerFilter;
  originalUrl: string;
  filteredUrl: string | null;
  exifCorrected: boolean;
  wasHeic: boolean;
  isProcessingFilter?: boolean;
}

export interface GeneratedPdfDocument {
  bytes: Uint8Array;
  blob: Blob;
  sizeBytes: number;
  pageCount: number;
  suggestedName: string;
  source: 'images' | 'word';
}

export interface ImagesToPdfModuleProps {
  onOpenPreview: (doc: GeneratedPdfDocument) => void;
}

export interface WordToPdfModuleProps {
  onOpenPreview: (doc: GeneratedPdfDocument) => void;
}

export type PdfToWordModuleProps = Record<string, never>;
