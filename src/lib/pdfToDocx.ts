import {
  AlignmentType,
  Document,
  HeadingLevel,
  ImageRun,
  Packer,
  PageBreak,
  Paragraph,
  TextRun,
} from 'docx';
import { ensureExtension } from './format';
import {
  renderPdfPageToCanvas,
  type PDFDocumentProxy,
} from './pdfWorker';

export type PdfToWordMode = 'editable-text' | 'page-images';

export type ExtractedBlockKind = 'heading1' | 'heading2' | 'heading3' | 'paragraph';

export interface ExtractedBlock {
  kind: ExtractedBlockKind;
  text: string;
  isBold: boolean;
  isItalic: boolean;
}

export interface ExtractedPdfPage {
  pageNumber: number;
  width: number;
  height: number;
  meaningfulCharCount: number;
  blocks: ExtractedBlock[];
}

export interface PdfWordAnalysis {
  pageCount: number;
  wordCount: number;
  meaningfulCharCount: number;
  charsPerPage: number;
  isLikelyScanned: boolean;
  medianBodyFontSize: number;
  excerpt: string;
  pages: ExtractedPdfPage[];
}

export interface GeneratedDocxDocument {
  blob: Blob;
  sizeBytes: number;
  pageCount: number;
  mode: PdfToWordMode;
  suggestedName: string;
}

interface RawTextItem {
  x: number;
  y: number;
  width: number;
  height: number;
  fontSize: number;
  str: string;
  hasEOL: boolean;
  isBold: boolean;
  isItalic: boolean;
}

interface VisualLine {
  y: number;
  minX: number;
  maxX: number;
  fontSize: number;
  text: string;
  isBold: boolean;
  isItalic: boolean;
  hasEOL: boolean;
}

interface PageRawLines {
  pageNumber: number;
  width: number;
  height: number;
  lines: VisualLine[];
  meaningfulCharCount: number;
}

const SCANNED_TOTAL_CHAR_THRESHOLD = 25;
const SCANNED_CHARS_PER_PAGE_THRESHOLD = 15;
const EXCERPT_MAX_CHARS = 2400;

// A4 page size in twips (1 inch = 1440 twips)
const A4_WIDTH_TWIPS = 11906;
const A4_HEIGHT_TWIPS = 16838;
const TEXT_MARGIN_TWIPS = 1440; // 1.0 in
const IMAGE_MARGIN_TWIPS = 720; // 0.5 in

// Safe printable dimensions in 96-DPI pixels that fit both A4 (698x1026) and US Letter (720x960)
// without spilling onto accidental blank pages in Microsoft Word or LibreOffice.
const IMAGE_MAX_WIDTH_PX = 670;
const IMAGE_MAX_HEIGHT_PX = 910;
const IMAGE_RENDER_SCALE = 2.5;
const IMAGE_MAX_PIXEL_DIMENSION = 3200;
const IMAGE_MAX_TOTAL_PIXELS = 9_000_000;
const IMAGE_JPEG_QUALITY = 0.95;

const CLOSING_PUNCTUATION_RE = /^[,.;:!?)\]}»”]/;
const LIST_ITEM_PREFIX_RE = /^(?:[•▪◦‣–—*-]|\d+[.)]|[a-zA-Z][.)])\s+/;
const SENTENCE_END_RE = /[.!?…:]$/;
const BOLD_FONT_RE = /bold|black|heavy|semibold|demi|medi/i;
const ITALIC_FONT_RE = /italic|oblique|slant/i;

function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

function isPdfTextItem(
  item: unknown,
): item is {
  str: string;
  transform: number[];
  width: number;
  height: number;
  hasEOL?: boolean;
  fontName?: string;
} {
  return (
    typeof item === 'object' &&
    item !== null &&
    'str' in item &&
    typeof (item as { str?: unknown }).str === 'string' &&
    'transform' in item &&
    Array.isArray((item as { transform?: unknown }).transform)
  );
}

function median(values: number[], fallback: number): number {
  if (values.length === 0) return fallback;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

function weightedMedian(
  entries: Array<{ value: number; weight: number }>,
  fallback: number,
): number {
  const valid = entries.filter(
    (entry) => Number.isFinite(entry.value) && entry.value > 0 && entry.weight > 0,
  );
  if (valid.length === 0) return fallback;

  valid.sort((a, b) => a.value - b.value);
  const totalWeight = valid.reduce((sum, entry) => sum + entry.weight, 0);
  const halfWeight = totalWeight / 2;

  let cumulative = 0;
  for (const entry of valid) {
    cumulative += entry.weight;
    if (cumulative >= halfWeight) {
      return entry.value;
    }
  }

  return valid[valid.length - 1].value;
}

function percentile(values: number[], p: number, fallback: number): number {
  if (values.length === 0) return fallback;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.floor((sorted.length - 1) * p)),
  );
  return sorted[index];
}

function clusterItemsIntoLines(items: RawTextItem[]): VisualLine[] {
  if (items.length === 0) return [];

  // PDF coordinates have origin at bottom-left, so top-to-bottom is descending Y.
  const sorted = [...items].sort((a, b) => {
    const dy = b.y - a.y;
    if (Math.abs(dy) > 0.5) return dy;
    return a.x - b.x;
  });

  const clusters: Array<{
    items: RawTextItem[];
    anchorY: number;
    avgFontSize: number;
  }> = [];

  for (const item of sorted) {
    let matchedCluster: (typeof clusters)[number] | null = null;
    let smallestDelta = Number.POSITIVE_INFINITY;

    for (let i = clusters.length - 1; i >= Math.max(0, clusters.length - 12); i -= 1) {
      const cluster = clusters[i];
      const threshold = Math.max(
        3,
        Math.min(item.fontSize, cluster.avgFontSize) * 0.45,
      );
      const deltaY = Math.abs(item.y - cluster.anchorY);
      if (deltaY <= threshold && deltaY < smallestDelta) {
        smallestDelta = deltaY;
        matchedCluster = cluster;
      }
    }

    if (matchedCluster) {
      matchedCluster.items.push(item);
      const count = matchedCluster.items.length;
      matchedCluster.anchorY =
        (matchedCluster.anchorY * (count - 1) + item.y) / count;
      matchedCluster.avgFontSize =
        (matchedCluster.avgFontSize * (count - 1) + item.fontSize) / count;
    } else {
      clusters.push({
        items: [item],
        anchorY: item.y,
        avgFontSize: item.fontSize,
      });
    }
  }

  const lines: VisualLine[] = [];

  for (const cluster of clusters) {
    const rowItems = [...cluster.items].sort((a, b) => a.x - b.x);
    let lineText = '';
    let prevRight: number | null = null;
    let prevFontSize = cluster.avgFontSize;
    let boldChars = 0;
    let italicChars = 0;
    let totalNonSpaceChars = 0;
    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let fontWeightSum = 0;
    let fontSizeSum = 0;
    let hasEOL = false;

    for (const span of rowItems) {
      const text = span.str;
      if (span.hasEOL) hasEOL = true;

      if (text.length === 0) continue;

      minX = Math.min(minX, span.x);
      maxX = Math.max(maxX, span.x + Math.max(0, span.width));

      const nonSpaceLen = text.replace(/\s+/g, '').length;
      if (nonSpaceLen > 0) {
        totalNonSpaceChars += nonSpaceLen;
        if (span.isBold) boldChars += nonSpaceLen;
        if (span.isItalic) italicChars += nonSpaceLen;
        fontSizeSum += span.fontSize * nonSpaceLen;
        fontWeightSum += nonSpaceLen;
      }

      if (lineText.length > 0 && prevRight !== null) {
        const gap = span.x - prevRight;
        const refSize = Math.min(prevFontSize, span.fontSize);
        const spaceThreshold = Math.max(1.2, refSize * 0.18);
        const prevEndsSpace = /\s$/.test(lineText);
        const currStartsSpace = /^\s/.test(text);
        const currStartsClosing = CLOSING_PUNCTUATION_RE.test(text);

        if (
          gap > spaceThreshold &&
          !prevEndsSpace &&
          !currStartsSpace &&
          !currStartsClosing
        ) {
          lineText += gap > refSize * 2.4 ? '  ' : ' ';
        }
      }

      lineText += text;
      prevRight = span.x + Math.max(0, span.width);
      prevFontSize = span.fontSize;
    }

    const cleanedText = lineText
      .replace(/\u00A0/g, ' ')
      .replace(/[ \t]{3,}/g, '  ')
      .trim();

    if (!cleanedText) continue;

    lines.push({
      y: cluster.anchorY,
      minX: Number.isFinite(minX) ? minX : 0,
      maxX: Number.isFinite(maxX) ? maxX : 0,
      fontSize: fontWeightSum > 0 ? fontSizeSum / fontWeightSum : cluster.avgFontSize,
      text: cleanedText,
      isBold: totalNonSpaceChars > 0 && boldChars / totalNonSpaceChars >= 0.72,
      isItalic:
        totalNonSpaceChars > 0 && italicChars / totalNonSpaceChars >= 0.72,
      hasEOL,
    });
  }

  // Final strict top-to-bottom sort by average line Y.
  lines.sort((a, b) => b.y - a.y);
  return lines;
}

function joinWrappedLineText(current: string, nextLine: string): string {
  // De-hyphenate natural word-wrap breaks (e.g. "docu-" + "mento" -> "documento").
  if (/[a-záéíóúñü]-$/i.test(current) && /^[a-záéíóúñü]/.test(nextLine)) {
    return `${current.slice(0, -1)}${nextLine}`;
  }
  return `${current} ${nextLine}`;
}

function classifyHeadingKind(
  line: VisualLine,
  bodyFontSize: number,
): ExtractedBlockKind | null {
  const ratio = bodyFontSize > 0 ? line.fontSize / bodyFontSize : 1;

  if (ratio >= 1.52 && line.text.length <= 180) {
    return 'heading1';
  }
  if (ratio >= 1.24 && line.text.length <= 220) {
    return 'heading2';
  }
  if (
    ratio >= 1.1 &&
    line.isBold &&
    line.text.length <= 130 &&
    !SENTENCE_END_RE.test(line.text)
  ) {
    return 'heading3';
  }

  return null;
}

function buildStructuredBlocksForPage(
  page: PageRawLines,
  bodyFontSize: number,
  medianLineSpacing: number,
): ExtractedBlock[] {
  const { lines } = page;
  if (lines.length === 0) return [];

  const leftMargin = percentile(
    lines.map((line) => line.minX),
    0.2,
    lines[0].minX,
  );
  const rightEdge = percentile(
    lines.map((line) => line.maxX),
    0.85,
    page.width * 0.85,
  );

  const blocks: ExtractedBlock[] = [];
  let activeParagraphLines: VisualLine[] = [];

  const flushParagraph = () => {
    if (activeParagraphLines.length === 0) return;

    let combined = activeParagraphLines[0].text;
    for (let i = 1; i < activeParagraphLines.length; i += 1) {
      combined = joinWrappedLineText(combined, activeParagraphLines[i].text);
    }

    const allBold = activeParagraphLines.every((line) => line.isBold);
    const allItalic = activeParagraphLines.every((line) => line.isItalic);

    blocks.push({
      kind: 'paragraph',
      text: combined.trim(),
      isBold: allBold,
      isItalic: allItalic,
    });
    activeParagraphLines = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const headingKind = classifyHeadingKind(line, bodyFontSize);

    if (headingKind) {
      flushParagraph();

      // Merge wrapped multi-line headings of the exact same heading tier when close vertically.
      const prevBlock = blocks[blocks.length - 1];
      const prevLine = i > 0 ? lines[i - 1] : null;
      const closeGap =
        prevLine !== null &&
        prevLine.y - line.y > 0 &&
        prevLine.y - line.y <= line.fontSize * 1.65;

      if (
        prevBlock &&
        prevBlock.kind === headingKind &&
        closeGap &&
        prevBlock.text.length + line.text.length <= 220
      ) {
        prevBlock.text = joinWrappedLineText(prevBlock.text, line.text);
      } else {
        blocks.push({
          kind: headingKind,
          text: line.text,
          isBold: true,
          isItalic: line.isItalic,
        });
      }
      continue;
    }

    if (activeParagraphLines.length === 0) {
      activeParagraphLines.push(line);
      continue;
    }

    const prevLine = activeParagraphLines[activeParagraphLines.length - 1];
    const verticalGap = prevLine.y - line.y;
    const isLargeVerticalGap = verticalGap > medianLineSpacing * 1.45;
    const isStrongIndent =
      line.minX - leftMargin > Math.max(14, bodyFontSize * 1.35) &&
      prevLine.minX - leftMargin <= bodyFontSize * 0.9;
    const isListStart = LIST_ITEM_PREFIX_RE.test(line.text);
    const prevEndedShortSentence =
      SENTENCE_END_RE.test(prevLine.text) &&
      rightEdge > leftMargin + 120 &&
      prevLine.maxX < leftMargin + (rightEdge - leftMargin) * 0.78;

    if (
      isLargeVerticalGap ||
      isStrongIndent ||
      isListStart ||
      prevEndedShortSentence
    ) {
      flushParagraph();
    }

    activeParagraphLines.push(line);
  }

  flushParagraph();
  return blocks;
}

function buildExcerpt(pages: ExtractedPdfPage[]): string {
  const parts: string[] = [];
  let length = 0;

  for (const page of pages) {
    for (const block of page.blocks) {
      if (!block.text) continue;
      if (length >= EXCERPT_MAX_CHARS) {
        return `${parts.join('\n\n').slice(0, EXCERPT_MAX_CHARS).trimEnd()}…`;
      }
      parts.push(block.text);
      length += block.text.length + 2;
    }
  }

  const joined = parts.join('\n\n').trim();
  if (joined.length > EXCERPT_MAX_CHARS) {
    return `${joined.slice(0, EXCERPT_MAX_CHARS).trimEnd()}…`;
  }
  return joined;
}

/**
 * Inspects every page of a loaded PDF document, reconstructs visual lines and
 * structured headings/paragraphs, computes text statistics, and automatically
 * detects scanned / image-only PDFs.
 */
export async function analyzePdfForWord(
  pdf: PDFDocumentProxy,
  onProgress?: (current: number, total: number) => void,
): Promise<PdfWordAnalysis> {
  const totalPages = pdf.numPages;
  const rawPages: PageRawLines[] = [];
  const fontSizeWeights: Array<{ value: number; weight: number }> = [];
  const lineGaps: number[] = [];

  onProgress?.(0, totalPages);

  for (let pageNumber = 1; pageNumber <= totalPages; pageNumber += 1) {
    const page = await pdf.getPage(pageNumber);

    try {
      const viewport = page.getViewport({ scale: 1 });
      const textContent = await page.getTextContent();
      const styles = textContent.styles ?? {};
      const items: RawTextItem[] = [];

      for (const rawItem of textContent.items) {
        if (!isPdfTextItem(rawItem)) continue;

        const transform = rawItem.transform;
        const scaleX = Number(transform[0]) || 0;
        const skewY = Number(transform[1]) || 0;
        const x = Number(transform[4]) || 0;
        const y = Number(transform[5]) || 0;
        const computedFontSize = Math.hypot(scaleX, skewY);
        const height = Math.abs(Number(rawItem.height) || 0);
        const fontSize = computedFontSize > 1 ? computedFontSize : height || 11;
        const width = Math.max(0, Number(rawItem.width) || 0);

        const fontName = rawItem.fontName ?? '';
        const fontFamily = styles[fontName]?.fontFamily ?? '';
        const fontSignature = `${fontName} ${fontFamily}`;

        items.push({
          x,
          y,
          width,
          height: height || fontSize,
          fontSize,
          str: rawItem.str,
          hasEOL: Boolean(rawItem.hasEOL),
          isBold: BOLD_FONT_RE.test(fontSignature),
          isItalic: ITALIC_FONT_RE.test(fontSignature),
        });
      }

      const lines = clusterItemsIntoLines(items);
      let pageChars = 0;

      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const nonWhitespace = line.text.replace(/\s+/g, '').length;
        pageChars += nonWhitespace;

        if (nonWhitespace > 0) {
          fontSizeWeights.push({
            value: Math.round(line.fontSize * 2) / 2,
            weight: nonWhitespace,
          });
        }

        if (i > 0) {
          const dy = lines[i - 1].y - line.y;
          if (dy > 2 && dy < line.fontSize * 3.8) {
            lineGaps.push(dy);
          }
        }
      }

      rawPages.push({
        pageNumber,
        width: viewport.width,
        height: viewport.height,
        lines,
        meaningfulCharCount: pageChars,
      });
    } finally {
      page.cleanup();
    }

    onProgress?.(pageNumber, totalPages);
    if (pageNumber % 4 === 0) {
      await nextAnimationFrame();
    }
  }

  const medianBodyFontSize = weightedMedian(fontSizeWeights, 11);
  const medianLineSpacing = median(lineGaps, medianBodyFontSize * 1.25);

  const pages: ExtractedPdfPage[] = rawPages.map((rawPage) => ({
    pageNumber: rawPage.pageNumber,
    width: rawPage.width,
    height: rawPage.height,
    meaningfulCharCount: rawPage.meaningfulCharCount,
    blocks: buildStructuredBlocksForPage(
      rawPage,
      medianBodyFontSize,
      medianLineSpacing,
    ),
  }));

  const meaningfulCharCount = pages.reduce(
    (sum, page) => sum + page.meaningfulCharCount,
    0,
  );
  const wordCount = pages.reduce((sum, page) => {
    const pageWords = page.blocks.reduce((blockSum, block) => {
      const tokens = block.text.trim().split(/\s+/).filter(Boolean);
      return blockSum + tokens.length;
    }, 0);
    return sum + pageWords;
  }, 0);

  const charsPerPage = totalPages > 0 ? meaningfulCharCount / totalPages : 0;
  const isLikelyScanned =
    meaningfulCharCount < SCANNED_TOTAL_CHAR_THRESHOLD ||
    charsPerPage < SCANNED_CHARS_PER_PAGE_THRESHOLD;

  return {
    pageCount: totalPages,
    wordCount,
    meaningfulCharCount,
    charsPerPage,
    isLikelyScanned,
    medianBodyFontSize,
    excerpt: buildExcerpt(pages),
    pages,
  };
}

/**
 * Generates an editable `.docx` document from analyzed PDF text blocks,
 * preserving headings, paragraphs, emphasis hints, and explicit page breaks.
 */
export async function convertPdfToEditableDocx(
  analysis: PdfWordAnalysis,
  suggestedName: string,
  onProgress?: (current: number, total: number) => void,
): Promise<GeneratedDocxDocument> {
  const finalName = ensureExtension(suggestedName, '.docx', 'Documento');
  const totalPages = Math.max(1, analysis.pages.length);
  const children: Paragraph[] = [];

  onProgress?.(0, totalPages);

  for (let pageIndex = 0; pageIndex < analysis.pages.length; pageIndex += 1) {
    const page = analysis.pages[pageIndex];

    if (page.blocks.length === 0) {
      children.push(
        new Paragraph({
          spacing: { after: 120 },
          children: [
            new TextRun({
              text: '',
              font: 'Calibri',
              size: 22,
            }),
          ],
        }),
      );
    } else {
      for (const block of page.blocks) {
        if (block.kind === 'heading1') {
          children.push(
            new Paragraph({
              heading: HeadingLevel.HEADING_1,
              spacing: { before: 240, after: 120 },
              children: [
                new TextRun({
                  text: block.text,
                  bold: true,
                  italics: block.isItalic,
                  font: 'Calibri',
                  size: 32,
                  color: '111827',
                }),
              ],
            }),
          );
        } else if (block.kind === 'heading2') {
          children.push(
            new Paragraph({
              heading: HeadingLevel.HEADING_2,
              spacing: { before: 200, after: 100 },
              children: [
                new TextRun({
                  text: block.text,
                  bold: true,
                  italics: block.isItalic,
                  font: 'Calibri',
                  size: 26,
                  color: '1F2937',
                }),
              ],
            }),
          );
        } else if (block.kind === 'heading3') {
          children.push(
            new Paragraph({
              heading: HeadingLevel.HEADING_3,
              spacing: { before: 160, after: 80 },
              children: [
                new TextRun({
                  text: block.text,
                  bold: true,
                  italics: block.isItalic,
                  font: 'Calibri',
                  size: 23,
                  color: '1F2937',
                }),
              ],
            }),
          );
        } else {
          children.push(
            new Paragraph({
              spacing: { after: 140, line: 276 },
              children: [
                new TextRun({
                  text: block.text,
                  bold: block.isBold,
                  italics: block.isItalic,
                  font: 'Calibri',
                  size: 22,
                  color: '111827',
                }),
              ],
            }),
          );
        }
      }
    }

    if (pageIndex < analysis.pages.length - 1) {
      children.push(
        new Paragraph({
          children: [new PageBreak()],
        }),
      );
    }

    onProgress?.(pageIndex + 1, totalPages);
    if ((pageIndex + 1) % 6 === 0) {
      await nextAnimationFrame();
    }
  }

  const doc = new Document({
    creator: 'Folio',
    title: finalName.replace(/\.docx$/i, ''),
    sections: [
      {
        properties: {
          page: {
            size: {
              width: A4_WIDTH_TWIPS,
              height: A4_HEIGHT_TWIPS,
            },
            margin: {
              top: TEXT_MARGIN_TWIPS,
              right: TEXT_MARGIN_TWIPS,
              bottom: TEXT_MARGIN_TWIPS,
              left: TEXT_MARGIN_TWIPS,
            },
          },
        },
        children,
      },
    ],
  });

  const blob = await Packer.toBlob(doc);

  return {
    blob,
    sizeBytes: blob.size,
    pageCount: analysis.pageCount,
    mode: 'editable-text',
    suggestedName: finalName,
  };
}

function canvasToImageBytes(
  canvas: HTMLCanvasElement,
): Promise<{ bytes: Uint8Array; type: 'jpg' | 'png' }> {
  return new Promise((resolve, reject) => {
    const handleFallbackDataUrl = () => {
      try {
        const dataUrl = canvas.toDataURL('image/jpeg', IMAGE_JPEG_QUALITY);
        const base64 = dataUrl.split(',')[1] ?? '';
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
          bytes[i] = binary.charCodeAt(i);
        }
        resolve({ bytes, type: 'jpg' });
      } catch (error) {
        reject(error);
      }
    };

    if (typeof canvas.toBlob !== 'function') {
      handleFallbackDataUrl();
      return;
    }

    canvas.toBlob(
      (blob) => {
        if (!blob) {
          handleFallbackDataUrl();
          return;
        }
        blob
          .arrayBuffer()
          .then((buffer) =>
            resolve({ bytes: new Uint8Array(buffer), type: 'jpg' }),
          )
          .catch(reject);
      },
      'image/jpeg',
      IMAGE_JPEG_QUALITY,
    );
  });
}

/**
 * Renders every page of a PDF at crisp high resolution (`scale: 2`) and embeds
 * each page as a sharp `ImageRun` inside a `.docx` document, scaled to fit
 * A4/US Letter printable bounds while preserving exact aspect ratio and page breaks.
 */
export async function convertPdfToImageDocx(
  pdf: PDFDocumentProxy,
  suggestedName: string,
  onProgress?: (current: number, total: number) => void,
): Promise<GeneratedDocxDocument> {
  const finalName = ensureExtension(suggestedName, '.docx', 'Documento');
  const totalPages = pdf.numPages;
  const paragraphs: Paragraph[] = [];

  onProgress?.(0, totalPages);

  for (let pageNumber = 1; pageNumber <= totalPages; pageNumber += 1) {
    const canvas = document.createElement('canvas');

    try {
      const metrics = await renderPdfPageToCanvas(
        pdf,
        pageNumber,
        canvas,
        IMAGE_RENDER_SCALE,
        {
          intent: 'print',
          maxPixelDimension: IMAGE_MAX_PIXEL_DIMENSION,
          maxTotalPixels: IMAGE_MAX_TOTAL_PIXELS,
          background: '#ffffff',
        },
      );

      const { bytes, type } = await canvasToImageBytes(canvas);

      const fitRatio = Math.min(
        IMAGE_MAX_WIDTH_PX / Math.max(1, metrics.width),
        IMAGE_MAX_HEIGHT_PX / Math.max(1, metrics.height),
      );
      const targetWidth = Math.max(1, Math.round(metrics.width * fitRatio));
      const targetHeight = Math.max(1, Math.round(metrics.height * fitRatio));

      const imageRun = new ImageRun({
        type,
        data: bytes,
        transformation: {
          width: targetWidth,
          height: targetHeight,
        },
        altText: {
          name: `pagina-${pageNumber}`,
          title: `Página ${pageNumber} de ${totalPages}`,
          description: `Página ${pageNumber} convertida desde PDF`,
        },
      });

      paragraphs.push(
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { before: 0, after: 0 },
          children:
            pageNumber < totalPages
              ? [imageRun, new PageBreak()]
              : [imageRun],
        }),
      );
    } finally {
      // Immediately release backing bitmap memory before moving to the next page.
      canvas.width = 0;
      canvas.height = 0;
    }

    onProgress?.(pageNumber, totalPages);
    await nextAnimationFrame();
  }

  const doc = new Document({
    creator: 'Folio',
    title: finalName.replace(/\.docx$/i, ''),
    sections: [
      {
        properties: {
          page: {
            size: {
              width: A4_WIDTH_TWIPS,
              height: A4_HEIGHT_TWIPS,
            },
            margin: {
              top: IMAGE_MARGIN_TWIPS,
              right: IMAGE_MARGIN_TWIPS,
              bottom: IMAGE_MARGIN_TWIPS,
              left: IMAGE_MARGIN_TWIPS,
            },
          },
        },
        children: paragraphs,
      },
    ],
  });

  const blob = await Packer.toBlob(doc);

  return {
    blob,
    sizeBytes: blob.size,
    pageCount: totalPages,
    mode: 'page-images',
    suggestedName: finalName,
  };
}
