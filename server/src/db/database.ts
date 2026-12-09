import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type {
  AnalysisResult,
  AnalysisStatus,
  AnalysisSummaryItem,
  AnalysisSynthesis,
  DocumentRecord,
  DocumentStatus,
  ExtractedFact,
  FactCategory,
  SafetyCheck,
  StageTiming,
  SupportedFileType,
} from '../../../shared/types';

interface SqlStatement {
  run: (...params: unknown[]) => unknown;
  get: (...params: unknown[]) => unknown;
  all: (...params: unknown[]) => unknown[];
}

interface SqliteAdapter {
  exec: (sql: string) => void;
  prepare: (sql: string) => SqlStatement;
  transaction: <T>(fn: (arg: T) => void) => (arg: T) => void;
  close: () => void;
}

let dbInstance: SqliteAdapter | null = null;

function resolveDbPath(): string {
  if (process.env.NODE_ENV === 'test') {
    return ':memory:';
  }
  const dataDir = path.resolve(__dirname, '../../data');
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }
  return path.join(dataDir, 'workbench.sqlite');
}

function openSqliteAdapter(dbPath: string): SqliteAdapter {
  const isMemory = dbPath === ':memory:';
  try {
    const nativeDb = new Database(dbPath);
    if (!isMemory) {
      nativeDb.pragma('journal_mode = WAL');
    }
    nativeDb.pragma('foreign_keys = ON');
    return {
      exec: (sql: string) => {
        nativeDb.exec(sql);
      },
      prepare: (sql: string) => nativeDb.prepare(sql) as unknown as SqlStatement,
      transaction: <T>(fn: (arg: T) => void) => nativeDb.transaction(fn),
      close: () => nativeDb.close(),
    };
  } catch (err) {
    // Fallback to Node 24's built-in node:sqlite when native .node addons are blocked by OS policy
    const code = (err as { code?: string })?.code;
    if (code !== 'ERR_DLOPEN_FAILED') {
      throw err;
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { DatabaseSync } = require('node:sqlite') as {
      DatabaseSync: new (filename: string) => {
        exec: (sql: string) => void;
        prepare: (sql: string) => SqlStatement;
        close: () => void;
      };
    };
    const syncDb = new DatabaseSync(dbPath);
    if (!isMemory) {
      syncDb.exec('PRAGMA journal_mode = WAL;');
    }
    syncDb.exec('PRAGMA foreign_keys = ON;');
    return {
      exec: (sql: string) => syncDb.exec(sql),
      prepare: (sql: string) => syncDb.prepare(sql),
      transaction: <T>(fn: (arg: T) => void) => {
        return (arg: T) => {
          syncDb.exec('BEGIN IMMEDIATE;');
          try {
            fn(arg);
            syncDb.exec('COMMIT;');
          } catch (txErr) {
            try {
              syncDb.exec('ROLLBACK;');
            } catch {
              // ignore rollback error
            }
            throw txErr;
          }
        };
      },
      close: () => syncDb.close(),
    };
  }
}

function initSchema(db: SqliteAdapter): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS analyses (
      id TEXT PRIMARY KEY,
      instruction TEXT NOT NULL,
      status TEXT NOT NULL,
      headline TEXT NOT NULL,
      summary TEXT NOT NULL,
      provider TEXT NOT NULL,
      synthesis_json TEXT NOT NULL,
      checks_json TEXT NOT NULL,
      timings_json TEXT NOT NULL,
      total_duration_ms INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY,
      analysis_id TEXT NOT NULL,
      filename TEXT NOT NULL,
      original_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      file_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      status TEXT NOT NULL,
      error_reason TEXT,
      unit_count INTEGER NOT NULL DEFAULT 0,
      chunk_count INTEGER NOT NULL DEFAULT 0,
      sha256 TEXT,
      FOREIGN KEY (analysis_id) REFERENCES analyses(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS extracted_facts (
      id TEXT PRIMARY KEY,
      analysis_id TEXT NOT NULL,
      document_id TEXT NOT NULL,
      filename TEXT NOT NULL,
      field TEXT NOT NULL,
      raw_field TEXT NOT NULL,
      value TEXT NOT NULL,
      normalized_value TEXT NOT NULL,
      category TEXT NOT NULL,
      locator TEXT NOT NULL,
      verbatim_quote TEXT NOT NULL,
      chunk_index INTEGER NOT NULL DEFAULT 0,
      confidence TEXT NOT NULL,
      FOREIGN KEY (analysis_id) REFERENCES analyses(id) ON DELETE CASCADE,
      FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_analyses_created_at ON analyses(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_documents_analysis_id ON documents(analysis_id);
    CREATE INDEX IF NOT EXISTS idx_facts_analysis_id ON extracted_facts(analysis_id);
    CREATE INDEX IF NOT EXISTS idx_facts_document_id ON extracted_facts(document_id);
  `);
}

export function getDb(): SqliteAdapter {
  if (!dbInstance) {
    dbInstance = openSqliteAdapter(resolveDbPath());
    initSchema(dbInstance);
  }
  return dbInstance;
}

export function closeDb(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}

export function resetTestDatabase(): void {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('resetTestDatabase may only be called when NODE_ENV=test');
  }
  const db = getDb();
  db.exec('DELETE FROM extracted_facts; DELETE FROM documents; DELETE FROM analyses;');
}

export function saveAnalysis(result: AnalysisResult): void {
  const db = getDb();

  const insertAnalysis = db.prepare(`
    INSERT INTO analyses (
      id, instruction, status, headline, summary, provider,
      synthesis_json, checks_json, timings_json, total_duration_ms, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertDocument = db.prepare(`
    INSERT INTO documents (
      id, analysis_id, filename, original_name, mime_type, file_type,
      size_bytes, status, error_reason, unit_count, chunk_count, sha256
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertFact = db.prepare(`
    INSERT INTO extracted_facts (
      id, analysis_id, document_id, filename, field, raw_field,
      value, normalized_value, category, locator, verbatim_quote,
      chunk_index, confidence
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const runTransaction = db.transaction((payload: AnalysisResult) => {
    insertAnalysis.run(
      payload.id,
      payload.instruction,
      payload.status,
      payload.synthesis.headline,
      payload.synthesis.summary,
      payload.synthesis.provider,
      JSON.stringify(payload.synthesis),
      JSON.stringify(payload.checks),
      JSON.stringify(payload.timings),
      payload.totalDurationMs,
      payload.createdAt,
    );

    for (const doc of payload.documents) {
      insertDocument.run(
        doc.id,
        payload.id,
        doc.filename,
        doc.originalName,
        doc.mimeType,
        doc.fileType,
        doc.sizeBytes,
        doc.status,
        doc.errorReason ?? null,
        doc.unitCount,
        doc.chunkCount,
        doc.sha256 ?? null,
      );
    }

    for (const fact of payload.facts) {
      insertFact.run(
        fact.id,
        payload.id,
        fact.documentId,
        fact.filename,
        fact.field,
        fact.rawField,
        fact.value,
        fact.normalizedValue,
        fact.category,
        fact.locator,
        fact.verbatimQuote,
        fact.chunkIndex,
        fact.confidence,
      );
    }
  });

  runTransaction(result);
}

interface AnalysisRow {
  id: string;
  instruction: string;
  status: string;
  headline: string;
  summary: string;
  provider: string;
  synthesis_json: string;
  checks_json: string;
  timings_json: string;
  total_duration_ms: number;
  created_at: string;
}

interface DocumentDbRow {
  id: string;
  analysis_id: string;
  filename: string;
  original_name: string;
  mime_type: string;
  file_type: string;
  size_bytes: number;
  status: string;
  error_reason: string | null;
  unit_count: number;
  chunk_count: number;
  sha256: string | null;
}

interface FactDbRow {
  id: string;
  analysis_id: string;
  document_id: string;
  filename: string;
  field: string;
  raw_field: string;
  value: string;
  normalized_value: string;
  category: string;
  locator: string;
  verbatim_quote: string;
  chunk_index: number;
  confidence: string;
}

export function listAnalyses(limit = 50): AnalysisSummaryItem[] {
  const db = getDb();
  const rows = db
    .prepare(
      `
      SELECT
        a.id,
        a.instruction,
        a.headline,
        a.status,
        a.created_at,
        a.provider,
        a.synthesis_json,
        (SELECT COUNT(*) FROM documents d WHERE d.analysis_id = a.id AND d.status = 'parsed') AS valid_document_count,
        (SELECT COUNT(*) FROM documents d WHERE d.analysis_id = a.id) AS total_document_count,
        (SELECT COUNT(*) FROM extracted_facts f WHERE f.analysis_id = a.id) AS fact_count
      FROM analyses a
      ORDER BY a.created_at DESC
      LIMIT ?
    `,
    )
    .all(limit) as Array<{
    id: string;
    instruction: string;
    headline: string;
    status: string;
    created_at: string;
    provider: string;
    synthesis_json: string;
    valid_document_count: number;
    total_document_count: number;
    fact_count: number;
  }>;

  return rows.map((row) => {
    const synthesis = JSON.parse(row.synthesis_json) as AnalysisSynthesis;
    return {
      id: row.id,
      instruction: row.instruction,
      headline: row.headline,
      status: row.status as AnalysisStatus,
      createdAt: row.created_at,
      validDocumentCount: Number(row.valid_document_count),
      totalDocumentCount: Number(row.total_document_count),
      factCount: Number(row.fact_count),
      discrepancyCount: synthesis.discrepancies.length,
      missingCount: synthesis.missingInfo.length,
      provider: row.provider,
    };
  });
}

export function getAnalysisById(id: string): AnalysisResult | null {
  const db = getDb();
  const analysisRow = db
    .prepare('SELECT * FROM analyses WHERE id = ?')
    .get(id) as AnalysisRow | undefined;

  if (!analysisRow) {
    return null;
  }

  const docRows = db
    .prepare('SELECT * FROM documents WHERE analysis_id = ? ORDER BY rowid ASC')
    .all(id) as DocumentDbRow[];

  const factRows = db
    .prepare('SELECT * FROM extracted_facts WHERE analysis_id = ? ORDER BY rowid ASC')
    .all(id) as FactDbRow[];

  const documents: DocumentRecord[] = docRows.map((d) => ({
    id: d.id,
    filename: d.filename,
    originalName: d.original_name,
    mimeType: d.mime_type,
    fileType: d.file_type as SupportedFileType | 'unknown',
    sizeBytes: Number(d.size_bytes),
    status: d.status as DocumentStatus,
    ...(d.error_reason ? { errorReason: d.error_reason } : {}),
    unitCount: Number(d.unit_count),
    chunkCount: Number(d.chunk_count),
    ...(d.sha256 ? { sha256: d.sha256 } : {}),
  }));

  const facts: ExtractedFact[] = factRows.map((f) => ({
    id: f.id,
    documentId: f.document_id,
    filename: f.filename,
    field: f.field,
    rawField: f.raw_field,
    value: f.value,
    normalizedValue: f.normalized_value,
    category: f.category as FactCategory,
    locator: f.locator,
    verbatimQuote: f.verbatim_quote,
    chunkIndex: Number(f.chunk_index),
    confidence: f.confidence as 'high' | 'medium',
  }));

  return {
    id: analysisRow.id,
    instruction: analysisRow.instruction,
    createdAt: analysisRow.created_at,
    status: analysisRow.status as AnalysisStatus,
    documents,
    facts,
    synthesis: JSON.parse(analysisRow.synthesis_json) as AnalysisSynthesis,
    checks: JSON.parse(analysisRow.checks_json) as SafetyCheck[],
    timings: JSON.parse(analysisRow.timings_json) as StageTiming[],
    totalDurationMs: Number(analysisRow.total_duration_ms),
  };
}
