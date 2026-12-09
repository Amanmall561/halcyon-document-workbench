import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { Express } from 'express';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  closeDb,
  getAnalysisById,
  listAnalyses,
  resetTestDatabase,
  saveAnalysis,
} from '../db/database';
import { createApp } from '../index';
import { extractFactsForDocument, normalizeFactValue, runAnalysisPipeline } from '../pipeline/analyzer';
import { parseUploadedDocument } from '../pipeline/parsers';

const SAMPLE_DOCS_DIR = path.resolve(__dirname, '../../../sample-docs');

function buildMultipartBody(
  fields: Record<string, string>,
  files: Array<{ fieldName: string; filename: string; contentType: string; content: Buffer }>,
): { boundary: string; body: Buffer } {
  const boundary = `----HalcyonTestBoundary${crypto.randomUUID().replace(/-/g, '')}`;
  const parts: Buffer[] = [];

  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        'utf8',
      ),
    );
  }

  for (const file of files) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${file.fieldName}"; filename="${file.filename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`,
        'utf8',
      ),
    );
    parts.push(file.content);
    parts.push(Buffer.from('\r\n', 'utf8'));
  }

  parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return { boundary, body: Buffer.concat(parts) };
}

async function invokeExpressApp(
  app: Express,
  opts: { method: string; url: string; headers?: Record<string, string>; body?: Buffer },
): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    const socket = new PassThrough();
    const req = new http.IncomingMessage(socket as unknown as import('node:net').Socket);
    req.method = opts.method;
    req.url = opts.url;
    req.headers = {
      host: 'localhost:4000',
      ...(opts.headers ?? {}),
    };

    const res = new http.ServerResponse(req);
    const chunks: Buffer[] = [];
    const outStream = new PassThrough();
    outStream.on('data', (chunk: Buffer) => chunks.push(chunk));
    res.assignSocket(outStream as unknown as import('node:net').Socket);

    res.on('finish', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const headerEndIdx = raw.indexOf('\r\n\r\n');
      const bodyStr = headerEndIdx >= 0 ? raw.slice(headerEndIdx + 4) : raw;
      try {
        resolve({
          status: res.statusCode,
          json: bodyStr ? JSON.parse(bodyStr) : null,
        });
      } catch (err) {
        reject(new Error(`Failed to parse response JSON: ${bodyStr} (${String(err)})`));
      }
    });

    res.on('error', reject);
    app(req, res);

    if (opts.body) {
      req.push(opts.body);
    }
    req.push(null);
  });
}

describe('Multi-Document Intelligence Pipeline & Persistence', () => {
  beforeEach(() => {
    resetTestDatabase();
  });

  afterAll(() => {
    closeDb();
  });

  it('rejects unsupported extensions, empty files, spoofed PDFs, and null-byte CSVs gracefully', async () => {
    const unsupported = await parseUploadedDocument({
      id: crypto.randomUUID(),
      originalName: '../evil/04_unsupported_attachment.xyz',
      mimeType: 'application/octet-stream',
      buffer: Buffer.from('hello world', 'utf8'),
    });
    expect(unsupported.document.status).toBe('rejected');
    expect(unsupported.document.filename).toBe('04_unsupported_attachment.xyz');
    expect(unsupported.document.errorReason).toMatch(/Unsupported file extension/i);

    const emptyTxt = await parseUploadedDocument({
      id: crypto.randomUUID(),
      originalName: 'empty.txt',
      mimeType: 'text/plain',
      buffer: Buffer.alloc(0),
    });
    expect(emptyTxt.document.status).toBe('rejected');
    expect(emptyTxt.document.errorReason).toMatch(/empty/i);

    const spoofedPdf = await parseUploadedDocument({
      id: crypto.randomUUID(),
      originalName: 'fake_contract.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('Not actually a PDF binary stream', 'utf8'),
    });
    expect(spoofedPdf.document.status).toBe('rejected');
    expect(spoofedPdf.document.errorReason).toMatch(/%PDF-/i);

    const binaryCsv = await parseUploadedDocument({
      id: crypto.randomUUID(),
      originalName: 'bad.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from([0x41, 0x2c, 0x42, 0x00, 0x0a]),
    });
    expect(binaryCsv.document.status).toBe('rejected');
    expect(binaryCsv.document.errorReason).toMatch(/null bytes/i);
  });

  it('parses genuine binary PDF fixture and preserves page/line locators', async () => {
    const pdfPath = path.join(SAMPLE_DOCS_DIR, '03_northstar_licence_certificate.pdf');
    const pdfBuffer = fs.readFileSync(pdfPath);

    const parsed = await parseUploadedDocument({
      id: crypto.randomUUID(),
      originalName: '03_northstar_licence_certificate.pdf',
      mimeType: 'application/pdf',
      buffer: pdfBuffer,
    });

    expect(parsed.document.status).toBe('parsed');
    expect(parsed.document.fileType).toBe('pdf');
    expect(parsed.document.unitCount).toBeGreaterThanOrEqual(6);

    const facts = extractFactsForDocument(parsed);
    const byField = new Map(facts.map((f) => [f.field, f]));

    expect(byField.get('Company Name')?.value).toBe('Northstar Logistics Limited');
    expect(byField.get('Licence Number')?.value).toBe('UK-LOG-88419');
    expect(byField.get('Licence Expiry')?.value).toBe('2025-12-31');
    expect(byField.get('Licence Number')?.locator).toMatch(/^page 1, line \d+/);
    expect(byField.get('Licence Number')?.verbatimQuote).toContain('UK-LOG-88419');
  });

  it('chunks large documents safely while preserving accurate line locators', async () => {
    const lines: string[] = ['Company Name: Northstar Logistics Ltd'];
    for (let i = 1; i <= 140; i += 1) {
      lines.push(`Audit Note ${i}: Synthetic compliance ledger line padding number ${i} for chunk boundary verification.`);
    }
    lines.push('Annual Revenue: $4,850,000');
    const buffer = Buffer.from(lines.join('\n'), 'utf8');

    const parsed = await parseUploadedDocument({
      id: crypto.randomUUID(),
      originalName: 'large_ledger.txt',
      mimeType: 'text/plain',
      buffer,
    });

    expect(parsed.document.status).toBe('parsed');
    expect(parsed.document.chunkCount).toBeGreaterThan(1);

    const facts = extractFactsForDocument(parsed);
    const revenueFact = facts.find((f) => f.field === 'Annual Revenue');
    expect(revenueFact).toBeDefined();
    expect(revenueFact?.chunkIndex).toBeGreaterThanOrEqual(1);
    expect(revenueFact?.locator).toBe(`line ${lines.length}`);
  });

  it('normalizes entity suffixes (Ltd == Limited) and detects cross-document discrepancies with provenance and SQLite persistence', async () => {
    expect(normalizeFactValue('Northstar Logistics Ltd', 'entity')).toBe(
      normalizeFactValue('Northstar Logistics Limited', 'entity'),
    );

    const fixtureNames = [
      '01_northstar_application.txt',
      '02_northstar_financials_fy2025.csv',
      '03_northstar_licence_certificate.pdf',
      '04_unsupported_attachment.xyz',
    ];

    const parsedDocs = await Promise.all(
      fixtureNames.map((name) =>
        parseUploadedDocument({
          id: crypto.randomUUID(),
          originalName: name,
          mimeType: name.endsWith('.pdf') ? 'application/pdf' : 'text/plain',
          buffer: fs.readFileSync(path.join(SAMPLE_DOCS_DIR, name)),
        }),
      ),
    );

    const result = await runAnalysisPipeline({
      instruction: 'Identify inconsistencies between the application form and supporting documents.',
      parsedDocuments: parsedDocs,
      validationDurationMs: 12,
    });

    expect(result.status).toBe('partial');
    expect(result.documents.filter((d) => d.status === 'parsed')).toHaveLength(3);
    expect(result.documents.filter((d) => d.status === 'rejected')).toHaveLength(1);

    const companyRow = result.synthesis.comparisonTable.find((r) => r.field === 'Company Name');
    expect(companyRow?.status).toBe('match');

    const discrepancyFields = result.synthesis.discrepancies.map((d) => d.field);
    expect(discrepancyFields).toContain('Annual Revenue');
    expect(discrepancyFields).toContain('Registered Address');
    expect(discrepancyFields).toContain('Licence Number');
    expect(discrepancyFields).toContain('Licence Expiry');
    expect(discrepancyFields).toContain('Net Profit');

    for (const disc of result.synthesis.discrepancies) {
      expect(disc.provenance.length).toBeGreaterThanOrEqual(2);
      for (const ref of disc.provenance) {
        expect(ref.locator.trim().length).toBeGreaterThan(0);
        expect(ref.verbatimQuote.trim().length).toBeGreaterThan(0);
      }
    }

    const taxIdMissing = result.synthesis.missingInfo.find((m) => m.field === 'Tax ID');
    expect(taxIdMissing).toBeDefined();
    expect(taxIdMissing?.importance).toBe('critical');
    expect(taxIdMissing?.missingInDocuments).toHaveLength(3);

    expect(result.checks.every((c) => c.passed)).toBe(true);

    // SQLite persistence round-trip
    saveAnalysis(result);
    const list = listAnalyses();
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe(result.id);
    expect(list[0].discrepancyCount).toBe(result.synthesis.discrepancies.length);

    const reloaded = getAnalysisById(result.id);
    expect(reloaded).not.toBeNull();
    expect(reloaded?.documents).toHaveLength(4);
    expect(reloaded?.facts).toHaveLength(result.facts.length);
    expect(reloaded?.synthesis.discrepancies).toHaveLength(result.synthesis.discrepancies.length);
  });

  it('serves REST endpoints for multipart upload, validation errors, and history retrieval', async () => {
    const app = createApp() as unknown as Express;

    const healthRes = await invokeExpressApp(app, { method: 'GET', url: '/api/health' });
    expect(healthRes.status).toBe(200);
    expect((healthRes.json as { status: string }).status).toBe('ok');

    // Upload all invalid files -> 422
    const badMultipart = buildMultipartBody(
      { instruction: 'Check docs' },
      [
        {
          fieldName: 'files',
          filename: 'bad.xyz',
          contentType: 'application/octet-stream',
          content: Buffer.from('bad', 'utf8'),
        },
      ],
    );
    const badRes = await invokeExpressApp(app, {
      method: 'POST',
      url: '/api/analyses',
      headers: {
        'content-type': `multipart/form-data; boundary=${badMultipart.boundary}`,
        'content-length': String(badMultipart.body.length),
      },
      body: badMultipart.body,
    });
    expect(badRes.status).toBe(422);

    // Upload valid + invalid fixtures -> 201 partial
    const goodFiles = [
      '01_northstar_application.txt',
      '02_northstar_financials_fy2025.csv',
      '03_northstar_licence_certificate.pdf',
      '04_unsupported_attachment.xyz',
    ].map((name) => ({
      fieldName: 'files',
      filename: name,
      contentType: name.endsWith('.pdf') ? 'application/pdf' : 'text/plain',
      content: fs.readFileSync(path.join(SAMPLE_DOCS_DIR, name)),
    }));

    const goodMultipart = buildMultipartBody(
      { instruction: 'Identify inconsistencies between the application form and supporting documents.' },
      goodFiles,
    );

    const postRes = await invokeExpressApp(app, {
      method: 'POST',
      url: '/api/analyses',
      headers: {
        'content-type': `multipart/form-data; boundary=${goodMultipart.boundary}`,
        'content-length': String(goodMultipart.body.length),
      },
      body: goodMultipart.body,
    });
    expect(postRes.status).toBe(201);
    const created = postRes.json as { id: string; status: string };
    expect(created.status).toBe('partial');

    const listRes = await invokeExpressApp(app, { method: 'GET', url: '/api/analyses' });
    expect(listRes.status).toBe(200);
    const listJson = listRes.json as { analyses: Array<{ id: string }> };
    expect(listJson.analyses.some((a) => a.id === created.id)).toBe(true);

    const getRes = await invokeExpressApp(app, {
      method: 'GET',
      url: `/api/analyses/${created.id}`,
    });
    expect(getRes.status).toBe(200);
    expect((getRes.json as { id: string }).id).toBe(created.id);
  });
});
