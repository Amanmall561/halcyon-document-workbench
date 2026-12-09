import crypto from 'node:crypto';
import path from 'node:path';
import { parse as parseCsv } from 'csv-parse/sync';
import pdfParse from 'pdf-parse';
import type { DocumentRecord, SupportedFileType } from '../../../shared/types';

export interface ParsedUnit {
  locator: string;
  text: string;
  verbatimQuote: string;
  keyHint?: string;
  valueHint?: string;
}

export interface ParsedDocumentResult {
  document: DocumentRecord;
  units: ParsedUnit[];
  rawText: string;
}

const ALLOWED_EXTENSIONS = new Set<SupportedFileType>(['pdf', 'csv', 'txt', 'md']);
const DEFAULT_MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024;
export const CHUNK_CHAR_LIMIT = 3500;

export function getMaxFileSizeBytes(): number {
  const envMb = Number(process.env.MAX_FILE_SIZE_MB);
  if (Number.isFinite(envMb) && envMb > 0) {
    return envMb * 1024 * 1024;
  }
  return DEFAULT_MAX_FILE_SIZE_BYTES;
}

export function sanitizeFilename(originalName: string): string {
  const base = path.basename(originalName || 'document').replace(/[\x00-\x1f\x7f]/g, '');
  const cleaned = base
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^\.+/, '');
  const trimmed = cleaned.slice(0, 120);
  return trimmed || 'document';
}

export function getFileExtension(filename: string): string {
  const ext = path.extname(filename).toLowerCase().replace(/^\./, '');
  return ext;
}

export function computeChunkCount(units: ParsedUnit[], charLimit = CHUNK_CHAR_LIMIT): number {
  if (units.length === 0) return 0;
  let chunks = 1;
  let currentChars = 0;
  for (const unit of units) {
    const unitLen = unit.text.length + 1;
    if (currentChars > 0 && currentChars + unitLen > charLimit) {
      chunks += 1;
      currentChars = unitLen;
    } else {
      currentChars += unitLen;
    }
  }
  return chunks;
}

function buildRejectedResult(
  id: string,
  filename: string,
  originalName: string,
  mimeType: string,
  fileType: SupportedFileType | 'unknown',
  sizeBytes: number,
  sha256: string,
  errorReason: string,
  status: 'rejected' | 'error' = 'rejected',
): ParsedDocumentResult {
  return {
    document: {
      id,
      filename,
      originalName,
      mimeType,
      fileType,
      sizeBytes,
      status,
      errorReason,
      unitCount: 0,
      chunkCount: 0,
      sha256,
    },
    units: [],
    rawText: '',
  };
}

function parsePlainTextOrMarkdown(text: string): ParsedUnit[] {
  const lines = text.split(/\r?\n/);
  const units: ParsedUnit[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    units.push({
      locator: `line ${i + 1}`,
      text: trimmed,
      verbatimQuote: trimmed,
    });
  }
  return units;
}

const KEY_HEADER_NAMES = new Set([
  'field',
  'metric',
  'key',
  'item',
  'attribute',
  'property',
  'label',
  'parameter',
  'name',
]);

const VALUE_HEADER_NAMES = new Set(['value', 'amount', 'detail', 'details', 'entry', 'val']);

function parseCsvDocument(text: string): ParsedUnit[] {
  const rawLines = text.split(/\r?\n/);
  const records = parseCsv(text, {
    columns: true,
    skip_empty_lines: true,
    trim: true,
    relax_column_count: true,
  }) as Array<Record<string, string>>;

  if (!records || records.length === 0) {
    throw new Error('CSV contains no data rows');
  }

  const headers = Object.keys(records[0]);
  if (headers.length === 0) {
    throw new Error('CSV header row is missing');
  }

  const normalizedHeaders = headers.map((h) => h.trim().toLowerCase());
  const isKeyValueShape =
    headers.length >= 2 &&
    (KEY_HEADER_NAMES.has(normalizedHeaders[0]) ||
      (headers.length === 2 && VALUE_HEADER_NAMES.has(normalizedHeaders[1])));

  const nonEmptyRawDataLines = rawLines.slice(1).filter((line) => line.trim().length > 0);
  const units: ParsedUnit[] = [];

  for (let idx = 0; idx < records.length; idx += 1) {
    const row = records[idx];
    const rowNumber = idx + 2; // 1-based line number accounting for header row
    const rawLine = nonEmptyRawDataLines[idx]?.trim();

    if (isKeyValueShape) {
      const keyCol = headers[0];
      const valCol =
        headers.find((h, i) => i > 0 && VALUE_HEADER_NAMES.has(h.trim().toLowerCase())) ??
        headers[1];
      const keyVal = String(row[keyCol] ?? '').trim();
      const valVal = String(row[valCol] ?? '').trim();
      if (!keyVal && !valVal) continue;

      const quote = rawLine || `${keyVal}: ${valVal}`;
      units.push({
        locator: `row ${rowNumber}`,
        text: `${keyVal}: ${valVal}`,
        verbatimQuote: quote,
        keyHint: keyVal,
        valueHint: valVal,
      });
    } else {
      for (const col of headers) {
        const cellVal = String(row[col] ?? '').trim();
        if (!cellVal) continue;
        units.push({
          locator: `row ${rowNumber}, col ${col}`,
          text: `${col}: ${cellVal}`,
          verbatimQuote: rawLine || `${col}: ${cellVal}`,
          keyHint: col,
          valueHint: cellVal,
        });
      }
    }
  }

  return units;
}

async function parsePdfDocument(buffer: Buffer): Promise<{ units: ParsedUnit[]; rawText: string }> {
  // Copy into a fresh unpooled Uint8Array so pdf.js never reads Node's shared Buffer pool slab
  const unpooledBytes = new Uint8Array(buffer);
  const parsed = await pdfParse(unpooledBytes as unknown as Buffer);
  const rawText = (parsed.text || '').trim();
  if (!rawText) {
    throw new Error('PDF contains no extractable text');
  }

  // Split by form feed if pdf-parse emitted page breaks; otherwise single page stream
  const pages = parsed.text.includes('\f') ? parsed.text.split('\f') : [parsed.text];
  const units: ParsedUnit[] = [];

  for (let p = 0; p < pages.length; p += 1) {
    const pageLines = pages[p].split(/\r?\n/);
    let pageLineNum = 0;
    for (const rawLine of pageLines) {
      pageLineNum += 1;
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      units.push({
        locator: `page ${p + 1}, line ${pageLineNum}`,
        text: trimmed,
        verbatimQuote: trimmed,
      });
    }
  }

  return { units, rawText };
}

export async function parseUploadedDocument(input: {
  id: string;
  originalName: string;
  mimeType: string;
  buffer: Buffer;
}): Promise<ParsedDocumentResult> {
  const sanitized = sanitizeFilename(input.originalName);
  const ext = getFileExtension(sanitized);
  const fileType: SupportedFileType | 'unknown' = ALLOWED_EXTENSIONS.has(ext as SupportedFileType)
    ? (ext as SupportedFileType)
    : 'unknown';
  const sizeBytes = input.buffer.length;
  const sha256 = crypto.createHash('sha256').update(input.buffer).digest('hex');

  if (fileType === 'unknown') {
    return buildRejectedResult(
      input.id,
      sanitized,
      input.originalName,
      input.mimeType,
      'unknown',
      sizeBytes,
      sha256,
      `Unsupported file extension ".${ext || 'none'}". Allowed: .pdf, .csv, .txt, .md`,
      'rejected',
    );
  }

  if (sizeBytes === 0) {
    return buildRejectedResult(
      input.id,
      sanitized,
      input.originalName,
      input.mimeType,
      fileType,
      sizeBytes,
      sha256,
      'File is empty (0 bytes)',
      'rejected',
    );
  }

  const maxBytes = getMaxFileSizeBytes();
  if (sizeBytes > maxBytes) {
    return buildRejectedResult(
      input.id,
      sanitized,
      input.originalName,
      input.mimeType,
      fileType,
      sizeBytes,
      sha256,
      `File size (${sizeBytes} bytes) exceeds ${Math.round(maxBytes / (1024 * 1024))}MB limit`,
      'rejected',
    );
  }

  if (fileType === 'pdf') {
    const hasMagicHeader =
      input.buffer.length >= 5 && input.buffer.subarray(0, 5).toString('ascii') === '%PDF-';
    if (!hasMagicHeader) {
      return buildRejectedResult(
        input.id,
        sanitized,
        input.originalName,
        input.mimeType,
        'pdf',
        sizeBytes,
        sha256,
        'Invalid PDF header: missing %PDF- magic bytes (possible spoofed or corrupted file)',
        'rejected',
      );
    }

    try {
      const { units, rawText } = await parsePdfDocument(input.buffer);
      if (units.length === 0) {
        return buildRejectedResult(
          input.id,
          sanitized,
          input.originalName,
          input.mimeType,
          'pdf',
          sizeBytes,
          sha256,
          'PDF contains no extractable text units',
          'error',
        );
      }

      return {
        document: {
          id: input.id,
          filename: sanitized,
          originalName: input.originalName,
          mimeType: input.mimeType,
          fileType: 'pdf',
          sizeBytes,
          status: 'parsed',
          unitCount: units.length,
          chunkCount: computeChunkCount(units),
          sha256,
        },
        units,
        rawText,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to parse PDF stream';
      return buildRejectedResult(
        input.id,
        sanitized,
        input.originalName,
        input.mimeType,
        'pdf',
        sizeBytes,
        sha256,
        `PDF parse failure: ${message}`,
        'error',
      );
    }
  }

  // Plain text formats (.csv, .txt, .md): check for null bytes indicating binary payload
  if (input.buffer.includes(0)) {
    return buildRejectedResult(
      input.id,
      sanitized,
      input.originalName,
      input.mimeType,
      fileType,
      sizeBytes,
      sha256,
      `Invalid ${fileType.toUpperCase()} content: binary null bytes detected`,
      'rejected',
    );
  }

  const rawText = input.buffer.toString('utf8');
  if (!rawText.trim()) {
    return buildRejectedResult(
      input.id,
      sanitized,
      input.originalName,
      input.mimeType,
      fileType,
      sizeBytes,
      sha256,
      'Document contains only whitespace',
      'rejected',
    );
  }

  try {
    const units =
      fileType === 'csv' ? parseCsvDocument(rawText) : parsePlainTextOrMarkdown(rawText);

    if (units.length === 0) {
      return buildRejectedResult(
        input.id,
        sanitized,
        input.originalName,
        input.mimeType,
        fileType,
        sizeBytes,
        sha256,
        'No extractable content units found',
        'rejected',
      );
    }

    return {
      document: {
        id: input.id,
        filename: sanitized,
        originalName: input.originalName,
        mimeType: input.mimeType,
        fileType,
        sizeBytes,
        status: 'parsed',
        unitCount: units.length,
        chunkCount: computeChunkCount(units),
        sha256,
      },
      units,
      rawText,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Malformed document structure';
    return buildRejectedResult(
      input.id,
      sanitized,
      input.originalName,
      input.mimeType,
      fileType,
      sizeBytes,
      sha256,
      `${fileType.toUpperCase()} parse failure: ${message}`,
      'error',
    );
  }
}
