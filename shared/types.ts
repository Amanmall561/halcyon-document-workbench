export type SupportedFileType = 'pdf' | 'csv' | 'txt' | 'md';
export type DocumentStatus = 'parsed' | 'rejected' | 'error';

export interface DocumentRecord {
  id: string;
  filename: string;
  originalName: string;
  mimeType: string;
  fileType: SupportedFileType | 'unknown';
  sizeBytes: number;
  status: DocumentStatus;
  errorReason?: string;
  unitCount: number;
  chunkCount: number;
  sha256?: string;
}

export type FactCategory =
  | 'entity'
  | 'address'
  | 'identifier'
  | 'date'
  | 'financial'
  | 'obligation'
  | 'other';

export interface ExtractedFact {
  id: string;
  documentId: string;
  filename: string;
  field: string;
  rawField: string;
  value: string;
  normalizedValue: string;
  category: FactCategory;
  locator: string;
  verbatimQuote: string;
  chunkIndex: number;
  confidence: 'high' | 'medium';
}

export interface ProvenanceRef {
  documentId: string;
  filename: string;
  factId: string;
  locator: string;
  verbatimQuote: string;
  value: string;
}

export interface ComparisonCell {
  value: string;
  normalizedValue: string;
  locator: string;
  verbatimQuote: string;
  factId: string;
}

export type ComparisonStatus = 'match' | 'discrepancy' | 'partial';

export interface ComparisonRow {
  field: string;
  category: FactCategory;
  status: ComparisonStatus;
  valuesByDocument: Record<string, ComparisonCell | null>;
  note?: string;
}

export type DiscrepancySeverity = 'high' | 'medium' | 'low';

export interface Discrepancy {
  id: string;
  field: string;
  severity: DiscrepancySeverity;
  explanation: string;
  provenance: ProvenanceRef[];
}

export interface MissingInfoItem {
  field: string;
  importance: 'critical' | 'recommended';
  missingInDocuments: string[];
  presentInDocuments: string[];
  reason: string;
}

export interface SafetyCheck {
  id: string;
  name: string;
  passed: boolean;
  detail: string;
}

export interface StageTiming {
  stage: string;
  durationMs: number;
}

export type AnalysisStatus = 'completed' | 'partial' | 'failed';

export interface AnalysisSynthesis {
  headline: string;
  summary: string;
  provider: string;
  comparisonTable: ComparisonRow[];
  discrepancies: Discrepancy[];
  missingInfo: MissingInfoItem[];
  assumptions: string[];
}

export interface AnalysisResult {
  id: string;
  instruction: string;
  createdAt: string;
  status: AnalysisStatus;
  documents: DocumentRecord[];
  facts: ExtractedFact[];
  synthesis: AnalysisSynthesis;
  checks: SafetyCheck[];
  timings: StageTiming[];
  totalDurationMs: number;
}

export interface AnalysisSummaryItem {
  id: string;
  instruction: string;
  headline: string;
  status: AnalysisStatus;
  createdAt: string;
  validDocumentCount: number;
  totalDocumentCount: number;
  factCount: number;
  discrepancyCount: number;
  missingCount: number;
  provider: string;
}
