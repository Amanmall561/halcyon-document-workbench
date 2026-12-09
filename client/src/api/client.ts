import type { AnalysisResult, AnalysisSummaryItem, DocumentRecord } from '../../../shared/types';

export interface ApiValidationFailure {
  error: string;
  documents?: DocumentRecord[];
}

export async function runAnalysis(instruction: string, files: File[]): Promise<AnalysisResult> {
  const formData = new FormData();
  formData.append('instruction', instruction);
  for (const file of files) {
    formData.append('files', file);
  }

  const response = await fetch('/api/analyses', {
    method: 'POST',
    body: formData,
  });

  const payload = await response.json();
  if (!response.ok) {
    const errPayload = payload as ApiValidationFailure;
    const detail = errPayload.documents
      ? errPayload.documents
          .filter((d) => d.errorReason)
          .map((d) => `${d.filename}: ${d.errorReason}`)
          .join(' | ')
      : '';
    throw new Error(detail ? `${errPayload.error} (${detail})` : errPayload.error || 'Analysis failed');
  }

  return payload as AnalysisResult;
}

export async function fetchAnalyses(): Promise<AnalysisSummaryItem[]> {
  const response = await fetch('/api/analyses');
  if (!response.ok) {
    throw new Error('Failed to load filed analyses');
  }
  const data = (await response.json()) as { analyses: AnalysisSummaryItem[] };
  return data.analyses;
}

export async function fetchAnalysisById(id: string): Promise<AnalysisResult> {
  const response = await fetch(`/api/analyses/${encodeURIComponent(id)}`);
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error || 'Failed to load analysis');
  }
  return (await response.json()) as AnalysisResult;
}
