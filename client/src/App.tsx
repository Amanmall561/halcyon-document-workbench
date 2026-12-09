import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { AnalysisResult, AnalysisSummaryItem } from '../../shared/types';
import { fetchAnalyses, fetchAnalysisById, runAnalysis } from './api/client';

type TabKey = 'comparison' | 'discrepancies' | 'facts' | 'missing';

const STARTER_INSTRUCTIONS = [
  {
    num: '01',
    text: 'Identify inconsistencies between the application form and supporting documents.',
  },
  {
    num: '02',
    text: 'Extract key dates, obligations, financial values, and missing information.',
  },
  {
    num: '03',
    text: 'Highlight discrepancies in names, addresses, licence details, or revenue figures.',
  },
  {
    num: '04',
    text: 'Compare the financial position and obligations across all uploaded documents.',
  },
];

const PIPELINE_STAGES = [
  'Validating magic bytes, file sizes & parsing document units',
  'Phase A — Extracting independent ground-truth facts & locators',
  'Phase B — Synthesizing cross-document comparison & discrepancies',
  'Running provenance verification checks & filing to SQLite',
];

function formatKb(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

function escapeCsvCell(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function buildMarkdownReport(result: AnalysisResult): string {
  const lines: string[] = [
    `# ${result.synthesis.headline}`,
    '',
    `- **Analysis ID**: \`${result.id}\``,
    `- **Instruction**: ${result.instruction}`,
    `- **Status**: ${result.status.toUpperCase()}`,
    `- **Provider**: ${result.synthesis.provider}`,
    `- **Created**: ${result.createdAt}`,
    '',
    '## Consolidated Summary (AI Interpretation)',
    result.synthesis.summary,
    '',
    '## Discrepancies with Source Provenance',
  ];

  if (result.synthesis.discrepancies.length === 0) {
    lines.push('No cross-document discrepancies detected.');
  } else {
    for (const d of result.synthesis.discrepancies) {
      lines.push(`### ${d.field} [${d.severity.toUpperCase()}]`);
      lines.push(d.explanation);
      for (const p of d.provenance) {
        lines.push(`- **EXTRACTED FACT** (${p.filename} · ${p.locator}): "${p.verbatimQuote}"`);
      }
      lines.push('');
    }
  }

  lines.push('## Missing Information');
  if (result.synthesis.missingInfo.length === 0) {
    lines.push('No missing baseline fields flagged.');
  } else {
    for (const m of result.synthesis.missingInfo) {
      lines.push(`- **${m.field}** (${m.importance.toUpperCase()}): ${m.reason}`);
    }
  }

  return lines.join('\n');
}

function buildComparisonCsv(result: AnalysisResult): string {
  const parsedDocs = result.documents.filter((d) => d.status === 'parsed');
  const headers = ['Field', 'Category', 'Status', ...parsedDocs.map((d) => d.filename), 'Note'];
  const rows = [headers.map(escapeCsvCell).join(',')];

  for (const row of result.synthesis.comparisonTable) {
    const cells = [
      row.field,
      row.category,
      row.status,
      ...parsedDocs.map((d) => {
        const cell = row.valuesByDocument[d.id];
        return cell ? `${cell.value} (${cell.locator})` : '—';
      }),
      row.note ?? '',
    ];
    rows.push(cells.map(escapeCsvCell).join(','));
  }
  return rows.join('\n');
}

export default function App(): React.ReactElement {
  const [instruction, setInstruction] = useState('');
  const [stagedFiles, setStagedFiles] = useState<File[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [isAnalysing, setIsAnalysing] = useState(false);
  const [activeStageIdx, setActiveStageIdx] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [analysis, setAnalysis] = useState<AnalysisResult | null>(null);
  const [activeTab, setActiveTab] = useState<TabKey>('comparison');
  const [factDocFilter, setFactDocFilter] = useState<string>('all');
  const [auditOpen, setAuditOpen] = useState(false);

  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyItems, setHistoryItems] = useState<AnalysisSummaryItem[]>([]);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    void loadHistory();
  }, []);

  useEffect(() => {
    if (!isAnalysing) return;
    setActiveStageIdx(0);
    const timer = window.setInterval(() => {
      setActiveStageIdx((prev) => (prev < PIPELINE_STAGES.length - 1 ? prev + 1 : prev));
    }, 450);
    return () => window.clearInterval(timer);
  }, [isAnalysing]);

  async function loadHistory(): Promise<void> {
    try {
      const items = await fetchAnalyses();
      setHistoryItems(items);
    } catch {
      // Non-blocking on initial boot
    }
  }

  function showToast(message: string): void {
    setToastMsg(message);
    window.setTimeout(() => {
      setToastMsg((current) => (current === message ? null : current));
    }, 2800);
  }

  function appendFiles(fileList: FileList | null): void {
    if (!fileList || fileList.length === 0) return;
    const incoming = Array.from(fileList);
    setStagedFiles((prev) => {
      const existingKeys = new Set(prev.map((f) => `${f.name}:${f.size}`));
      const merged = [...prev];
      for (const f of incoming) {
        const key = `${f.name}:${f.size}`;
        if (!existingKeys.has(key) && merged.length < 10) {
          merged.push(f);
          existingKeys.add(key);
        }
      }
      return merged;
    });
    setErrorMsg(null);
  }

  function removeFile(index: number): void {
    setStagedFiles((prev) => prev.filter((_, idx) => idx !== index));
  }

  async function handleAnalyse(e?: React.FormEvent): Promise<void> {
    if (e) e.preventDefault();
    const trimmed = instruction.trim();
    if (!trimmed) {
      setErrorMsg('Please enter an analysis instruction or select a starter card below.');
      return;
    }
    if (stagedFiles.length === 0) {
      setErrorMsg('Please add at least one document (.pdf, .csv, .txt, .md) to analyse.');
      return;
    }

    setErrorMsg(null);
    setIsAnalysing(true);
    try {
      const result = await runAnalysis(trimmed, stagedFiles);
      setAnalysis(result);
      setActiveTab(result.synthesis.discrepancies.length > 0 ? 'comparison' : 'facts');
      setFactDocFilter('all');
      setAuditOpen(false);
      await loadHistory();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to complete analysis.');
    } finally {
      setIsAnalysing(false);
    }
  }

  async function handleOpenHistoryItem(id: string): Promise<void> {
    try {
      const loaded = await fetchAnalysisById(id);
      setAnalysis(loaded);
      setInstruction(loaded.instruction);
      setActiveTab('comparison');
      setFactDocFilter('all');
      setHistoryOpen(false);
      setErrorMsg(null);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to open filed analysis');
    }
  }

  async function copyText(text: string, label: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      showToast(`Copied ${label} to clipboard`);
    } catch {
      showToast(`Clipboard access unavailable for ${label}`);
    }
  }

  const parsedDocs = useMemo(
    () => (analysis ? analysis.documents.filter((d) => d.status === 'parsed') : []),
    [analysis],
  );

  const filteredFacts = useMemo(() => {
    if (!analysis) return [];
    if (factDocFilter === 'all') return analysis.facts;
    return analysis.facts.filter((f) => f.documentId === factDocFilter);
  }, [analysis, factDocFilter]);

  const passedChecksCount = useMemo(
    () => (analysis ? analysis.checks.filter((c) => c.passed).length : 0),
    [analysis],
  );

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-inner">
          <button
            type="button"
            className="brand-group"
            onClick={() => {
              setAnalysis(null);
              setErrorMsg(null);
            }}
            title="Return to Today's Desk"
          >
            <span className="brand-mark" />
            <span className="brand-title">Halcyon Desk</span>
            <span className="brand-divider">|</span>
            <span className="brand-subtitle">MULTI-DOCUMENT INTELLIGENCE WORKBENCH</span>
          </button>

          <div className="topbar-actions">
            {analysis && (
              <button
                type="button"
                className="btn-ghost"
                onClick={() => {
                  setAnalysis(null);
                  setErrorMsg(null);
                }}
              >
                New Brief
              </button>
            )}
            <button
              type="button"
              className="btn-filed"
              onClick={() => {
                void loadHistory();
                setHistoryOpen(true);
              }}
            >
              FILED <span className="filed-count">({historyItems.length})</span>
            </button>
          </div>
        </div>
      </header>

      <main className="main-container">
        <section className="composer-card">
          <form onSubmit={handleAnalyse}>
            <div className="instruction-row">
              <input
                type="text"
                className="instruction-input"
                placeholder="Enter an analysis instruction (e.g. Identify inconsistencies across uploaded filings)..."
                value={instruction}
                onChange={(e) => setInstruction(e.target.value)}
              />
              <button
                type="submit"
                className="btn-analyse"
                disabled={isAnalysing}
              >
                {isAnalysing ? 'Analysing...' : 'Analyse'}
              </button>
            </div>
          </form>

          <div
            className={`dropzone ${isDragging ? 'dragging' : ''}`}
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragging(false);
              appendFiles(e.dataTransfer.files);
            }}
          >
            <div className="dropzone-header">
              <div>
                <span className="dropzone-hint">
                  <strong>Drag &amp; drop documents</strong> to extract and cross-check independently
                </span>
                <span className="dropzone-sub">PDF, CSV, TXT, MD · max 10 files · 10 MB/file</span>
              </div>
              <div>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  hidden
                  onChange={(e) => {
                    appendFiles(e.target.files);
                    e.target.value = '';
                  }}
                />
                <button
                  type="button"
                  className="btn-add-files"
                  onClick={() => fileInputRef.current?.click()}
                >
                  + Add Files
                </button>
              </div>
            </div>

            {stagedFiles.length > 0 && (
              <div className="file-chips">
                {stagedFiles.map((file, idx) => (
                  <span className="file-chip" key={`${file.name}-${file.size}-${idx}`}>
                    <span>{file.name}</span>
                    <span className="file-chip-size">{formatKb(file.size)}</span>
                    <button
                      type="button"
                      className="file-chip-remove"
                      onClick={() => removeFile(idx)}
                      aria-label={`Remove ${file.name}`}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          {errorMsg && <div className="error-banner">{errorMsg}</div>}
        </section>

        {isAnalysing && (
          <section className="filing-panel">
            <div className="filing-header">
              <span className="pulse-dot" />
              <span className="filing-title">FILING · RUNNING TWO-PHASE PROVENANCE PIPELINE</span>
            </div>
            <div className="filing-stages">
              {PIPELINE_STAGES.map((stage, idx) => {
                const stateClass =
                  idx < activeStageIdx ? 'done' : idx === activeStageIdx ? 'active' : '';
                return (
                  <div className={`filing-stage ${stateClass}`} key={stage}>
                    <span>{idx < activeStageIdx ? '✓' : idx === activeStageIdx ? '▸' : '·'}</span>
                    <span>{stage}</span>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {!isAnalysing && !analysis && (
          <section>
            <div className="landing-hero">
              <div className="landing-eyebrow">ISOLATED EXTRACTION · VERIFIED PROVENANCE</div>
              <h1 className="landing-headline">
                Upload documents. Get a filed intelligence brief.
              </h1>
              <p className="landing-sub">
                Phase A extracts verbatim, locator-anchored facts from each document independently.
                Phase B synthesizes cross-document comparisons, discrepancies, and missing-field
                reports without blurring fact and interpretation.
              </p>
            </div>

            <div className="desk-section-label">TODAY&apos;S DESK — STARTER INSTRUCTIONS</div>
            <div className="starter-grid">
              {STARTER_INSTRUCTIONS.map((item) => (
                <button
                  key={item.num}
                  type="button"
                  className="starter-card"
                  onClick={() => {
                    setInstruction(item.text);
                    setErrorMsg(null);
                  }}
                >
                  <span className="starter-num">{item.num}</span>
                  <span className="starter-text">{item.text}</span>
                </button>
              ))}
            </div>
          </section>
        )}

        {!isAnalysing && analysis && (
          <section className="results-grid">
            <div>
              <div className="meta-strip">
                <span className="mono-meta">FILED #{analysis.id.slice(0, 8)}</span>
                <span className="mono-meta">·</span>
                <span className="mono-meta">{formatDate(analysis.createdAt)}</span>
                <span className="mono-meta">·</span>
                <span className="mono-meta">{analysis.synthesis.provider}</span>
                <span className="mono-meta">·</span>
                <span className="mono-meta">{analysis.totalDurationMs} MS</span>
                <span className="badge badge-ai">AI INTERPRETATION</span>
                {analysis.status === 'partial' && (
                  <span className="badge badge-warn">PARTIAL</span>
                )}
              </div>

              <h1 className="result-headline">{analysis.synthesis.headline}</h1>
              <div className="summary-callout">{analysis.synthesis.summary}</div>

              <div className="kpi-strip">
                <div className="kpi-card">
                  <div className="kpi-label">Valid Sources</div>
                  <div className="kpi-value">
                    {parsedDocs.length}/{analysis.documents.length}
                  </div>
                </div>
                <div className="kpi-card">
                  <div className="kpi-label">Extracted Facts</div>
                  <div className="kpi-value">{analysis.facts.length}</div>
                </div>
                <div className="kpi-card">
                  <div className="kpi-label">Discrepancies</div>
                  <div className="kpi-value">{analysis.synthesis.discrepancies.length}</div>
                </div>
                <div className="kpi-card">
                  <div className="kpi-label">Missing Fields</div>
                  <div className="kpi-value">{analysis.synthesis.missingInfo.length}</div>
                </div>
              </div>

              <div className="tab-bar">
                <button
                  type="button"
                  className={`tab-btn ${activeTab === 'comparison' ? 'active' : ''}`}
                  onClick={() => setActiveTab('comparison')}
                >
                  Comparison Table ({analysis.synthesis.comparisonTable.length})
                </button>
                <button
                  type="button"
                  className={`tab-btn ${activeTab === 'discrepancies' ? 'active' : ''}`}
                  onClick={() => setActiveTab('discrepancies')}
                >
                  Discrepancies ({analysis.synthesis.discrepancies.length})
                </button>
                <button
                  type="button"
                  className={`tab-btn ${activeTab === 'facts' ? 'active' : ''}`}
                  onClick={() => setActiveTab('facts')}
                >
                  Extracted Facts ({analysis.facts.length})
                </button>
                <button
                  type="button"
                  className={`tab-btn ${activeTab === 'missing' ? 'active' : ''}`}
                  onClick={() => setActiveTab('missing')}
                >
                  Missing Info ({analysis.synthesis.missingInfo.length})
                </button>
              </div>

              {activeTab === 'comparison' && (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Field</th>
                        <th>Status</th>
                        {parsedDocs.map((doc) => (
                          <th key={doc.id}>{doc.filename}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {analysis.synthesis.comparisonTable.map((row) => (
                        <tr key={row.field}>
                          <td>
                            <div className="cell-field">{row.field}</div>
                            {row.note && <div className="cell-note">{row.note}</div>}
                          </td>
                          <td>
                            <span
                              className={`badge ${
                                row.status === 'match'
                                  ? 'badge-fact'
                                  : row.status === 'discrepancy'
                                    ? 'badge-fail'
                                    : 'badge-warn'
                              }`}
                            >
                              {row.status}
                            </span>
                          </td>
                          {parsedDocs.map((doc) => {
                            const cell = row.valuesByDocument[doc.id];
                            if (!cell) {
                              return (
                                <td key={doc.id}>
                                  <span className="cell-empty">—</span>
                                </td>
                              );
                            }
                            return (
                              <td key={doc.id} title={cell.verbatimQuote}>
                                <div className="cell-val">{cell.value}</div>
                                <div className="cell-loc">{cell.locator}</div>
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {activeTab === 'discrepancies' && (
                <div className="card-stack">
                  {analysis.synthesis.discrepancies.length === 0 ? (
                    <div className="discrepancy-card">
                      <p className="discrepancy-explanation">
                        No cross-document discrepancies were detected across the extracted fields.
                      </p>
                    </div>
                  ) : (
                    analysis.synthesis.discrepancies.map((disc) => (
                      <article className="discrepancy-card" key={disc.id}>
                        <div className="discrepancy-head">
                          <h3 className="discrepancy-title">{disc.field}</h3>
                          <div className="discrepancy-badges">
                            <span
                              className={`badge ${
                                disc.severity === 'high'
                                  ? 'badge-fail'
                                  : disc.severity === 'medium'
                                    ? 'badge-warn'
                                    : 'badge-muted'
                              }`}
                            >
                              {disc.severity} severity
                            </span>
                            <span className="badge badge-ai">INTERPRETATION</span>
                          </div>
                        </div>
                        <p className="discrepancy-explanation">{disc.explanation}</p>
                        <div className="provenance-list">
                          {disc.provenance.map((ref) => (
                            <div className="provenance-block" key={ref.factId}>
                              <div className="provenance-label-row">
                                <span className="badge badge-fact">EXTRACTED FACT</span>
                                <span className="provenance-source">
                                  {ref.filename} · {ref.locator}
                                </span>
                              </div>
                              <div className="provenance-quote">&ldquo;{ref.verbatimQuote}&rdquo;</div>
                            </div>
                          ))}
                        </div>
                      </article>
                    ))
                  )}
                </div>
              )}

              {activeTab === 'facts' && (
                <div>
                  <div className="filter-row">
                    <span className="badge badge-fact">
                      GROUND-TRUTH PHASE A RECORDS · UNALTERED SOURCE LOCATORS
                    </span>
                    <select
                      className="filter-select"
                      value={factDocFilter}
                      onChange={(e) => setFactDocFilter(e.target.value)}
                    >
                      <option value="all">All Documents ({analysis.facts.length})</option>
                      {parsedDocs.map((doc) => (
                        <option key={doc.id} value={doc.id}>
                          {doc.filename}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="table-wrap">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Document</th>
                          <th>Field</th>
                          <th>Extracted Value</th>
                          <th>Locator</th>
                          <th>Verbatim Quote</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredFacts.map((fact) => (
                          <tr key={fact.id}>
                            <td className="provenance-source">{fact.filename}</td>
                            <td className="cell-field">{fact.field}</td>
                            <td className="cell-val">{fact.value}</td>
                            <td className="cell-loc">{fact.locator}</td>
                            <td className="quote-text">&ldquo;{fact.verbatimQuote}&rdquo;</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {activeTab === 'missing' && (
                <div className="card-stack">
                  {analysis.synthesis.missingInfo.length === 0 ? (
                    <div className="discrepancy-card">
                      <p className="discrepancy-explanation">
                        All baseline compliance fields are present across the parsed documents.
                      </p>
                    </div>
                  ) : (
                    analysis.synthesis.missingInfo.map((item) => (
                      <article className="discrepancy-card" key={item.field}>
                        <div className="discrepancy-head">
                          <h3 className="discrepancy-title">{item.field}</h3>
                          <span
                            className={`badge ${
                              item.importance === 'critical' ? 'badge-fail' : 'badge-warn'
                            }`}
                          >
                            {item.importance}
                          </span>
                        </div>
                        <p className="discrepancy-explanation">{item.reason}</p>
                        <div className="cell-loc">
                          Missing in: {item.missingInDocuments.join(', ') || 'None'}
                          {item.presentInDocuments.length > 0 &&
                            ` · Present in: ${item.presentInDocuments.join(', ')}`}
                        </div>
                      </article>
                    ))
                  )}
                </div>
              )}

              <div className="audit-drawer">
                <button
                  type="button"
                  className="audit-toggle"
                  onClick={() => setAuditOpen((prev) => !prev)}
                >
                  <span>
                    NOTES ON THIS ANALYSIS ({passedChecksCount} of {analysis.checks.length} checks passed)
                  </span>
                  <span>{auditOpen ? 'HIDE ▲' : 'EXPAND ▼'}</span>
                </button>
                {auditOpen && (
                  <div className="audit-body">
                    <div>
                      <h4 className="audit-subheading">Safety &amp; Provenance Checks</h4>
                      {analysis.checks.map((chk) => (
                        <div className="check-item" key={chk.id}>
                          <span className={chk.passed ? 'check-icon-pass' : 'check-icon-warn'}>
                            {chk.passed ? '✓' : '⚠'}
                          </span>
                          <div>
                            <strong>{chk.name}</strong>
                            <div style={{ color: 'var(--text-secondary)' }}>{chk.detail}</div>
                          </div>
                        </div>
                      ))}
                    </div>
                    <div>
                      <h4 className="audit-subheading">Pipeline Stage Timings</h4>
                      {analysis.timings.map((t) => (
                        <div className="timing-row" key={t.stage}>
                          <span>{t.stage}</span>
                          <span>{t.durationMs} ms</span>
                        </div>
                      ))}
                      <div className="timing-row" style={{ color: 'var(--text-primary)' }}>
                        <span>total_pipeline</span>
                        <span>{analysis.totalDurationMs} ms</span>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              <div className="action-bar">
                <button
                  type="button"
                  className="btn-copy"
                  onClick={() => void copyText(buildMarkdownReport(analysis), 'Answer (Markdown)')}
                >
                  Copy Answer (Markdown)
                </button>
                <button
                  type="button"
                  className="btn-copy"
                  onClick={() => void copyText(buildComparisonCsv(analysis), 'Comparison (CSV)')}
                >
                  Copy Comparison (CSV)
                </button>
                <button
                  type="button"
                  className="btn-copy"
                  onClick={() => void copyText(JSON.stringify(analysis, null, 2), 'Payload (JSON)')}
                >
                  Copy Payload (JSON)
                </button>
              </div>
            </div>

            <aside className="rail">
              <div className="rail-card">
                <h3 className="rail-title">DOCUMENTS DRAWN ON</h3>
                {analysis.documents.map((doc) => (
                  <div
                    key={doc.id}
                    className={`doc-item ${doc.status === 'parsed' ? 'parsed' : 'rejected'}`}
                  >
                    <div className="doc-name">{doc.filename}</div>
                    <div className="doc-stats">
                      {doc.status.toUpperCase()} · {doc.fileType.toUpperCase()} · {formatKb(doc.sizeBytes)}
                      {doc.status === 'parsed' &&
                        ` · ${doc.unitCount} units · ${doc.chunkCount} chunk${doc.chunkCount === 1 ? '' : 's'}`}
                    </div>
                    {doc.errorReason && <div className="doc-error">{doc.errorReason}</div>}
                  </div>
                ))}
              </div>

              <div className="rail-card">
                <h3 className="rail-title">FACT VS. INTERPRETATION</h3>
                <p className="rail-copy">
                  <strong style={{ color: 'var(--sem-pass)' }}>Extracted Facts</strong> are
                  immutable verbatim quotes captured in Phase A with exact document locators.{' '}
                  <strong style={{ color: 'var(--accent-coral)' }}>AI Interpretation</strong>{' '}
                  covers Phase B summaries, variance calculations, and discrepancy explanations
                  synthesized strictly over those facts.
                </p>
              </div>

              <div className="rail-card">
                <h3 className="rail-title">WHAT WAS ASSUMED</h3>
                <ul className="assumption-list">
                  {analysis.synthesis.assumptions.map((assumption, idx) => (
                    <li key={idx}>{assumption}</li>
                  ))}
                </ul>
              </div>
            </aside>
          </section>
        )}
      </main>

      {historyOpen && (
        <div
          className="drawer-backdrop"
          onClick={() => setHistoryOpen(false)}
        >
          <div
            className="drawer-panel"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="drawer-header">
              <span className="drawer-title">FILED ANALYSES ({historyItems.length})</span>
              <button
                type="button"
                className="drawer-close"
                onClick={() => setHistoryOpen(false)}
              >
                ESC
              </button>
            </div>
            <div className="drawer-body">
              {historyItems.length === 0 ? (
                <p className="rail-copy">No analyses have been filed in SQLite yet.</p>
              ) : (
                historyItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="history-card"
                    onClick={() => void handleOpenHistoryItem(item.id)}
                  >
                    <div className="meta-strip" style={{ marginBottom: 4 }}>
                      <span
                        className={`badge ${
                          item.status === 'partial'
                            ? 'badge-warn'
                            : item.status === 'failed'
                              ? 'badge-fail'
                              : 'badge-fact'
                        }`}
                      >
                        {item.status}
                      </span>
                      <span className="mono-meta">{item.validDocumentCount}/{item.totalDocumentCount} DOCS</span>
                      <span className="mono-meta">{item.discrepancyCount} DISC</span>
                    </div>
                    <div className="history-headline">{item.headline}</div>
                    <div className="history-instruction">{item.instruction}</div>
                    <div className="history-meta">
                      <span>{formatDate(item.createdAt)}</span>
                      <span>{item.factCount} facts</span>
                    </div>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {toastMsg && <div className="toast">{toastMsg}</div>}
    </div>
  );
}
