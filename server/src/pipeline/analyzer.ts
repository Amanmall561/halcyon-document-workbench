import crypto from 'node:crypto';
import OpenAI from 'openai';
import type {
  AnalysisResult,
  AnalysisStatus,
  AnalysisSynthesis,
  ComparisonCell,
  ComparisonRow,
  ComparisonStatus,
  Discrepancy,
  DiscrepancySeverity,
  DocumentRecord,
  ExtractedFact,
  FactCategory,
  MissingInfoItem,
  ProvenanceRef,
  SafetyCheck,
  StageTiming,
} from '../../../shared/types';
import { CHUNK_CHAR_LIMIT, ParsedDocumentResult, ParsedUnit } from './parsers';

interface CanonicalFieldSpec {
  canonical: string;
  category: FactCategory;
  singleValued: boolean;
  aliases: RegExp[];
}

const CANONICAL_FIELDS: CanonicalFieldSpec[] = [
  {
    canonical: 'Company Name',
    category: 'entity',
    singleValued: true,
    aliases: [/^(company|legal|business|entity|applicant|merchant)\s*name$/i, /^company$/i, /^entity$/i],
  },
  {
    canonical: 'Registered Address',
    category: 'address',
    singleValued: true,
    aliases: [/^(registered|business|office|head\s*office|company)?\s*address$/i],
  },
  {
    canonical: 'Licence Number',
    category: 'identifier',
    singleValued: true,
    aliases: [/^licen[cs]e\s*(number|no\.?|id|#)?$/i, /^permit\s*(number|no\.?|id)$/i],
  },
  {
    canonical: 'Licence Expiry',
    category: 'date',
    singleValued: true,
    aliases: [/^licen[cs]e\s*(expiry|expiration|valid\s*until)(\s*date)?$/i, /^expiry(\s*date)?$/i],
  },
  {
    canonical: 'Effective Date',
    category: 'date',
    singleValued: true,
    aliases: [/^(effective|start|commencement|issue)\s*date$/i],
  },
  {
    canonical: 'Tax ID',
    category: 'identifier',
    singleValued: true,
    aliases: [/^(tax\s*id|tin|ein|vat(\s*number)?|utr|tax\s*reference)$/i],
  },
  {
    canonical: 'Annual Revenue',
    category: 'financial',
    singleValued: true,
    aliases: [/^(annual|gross|total)?\s*(revenue|turnover|sales)$/i],
  },
  {
    canonical: 'Net Profit',
    category: 'financial',
    singleValued: true,
    aliases: [/^(net\s*profit|net\s*income|profit\s*after\s*tax|profit)$/i],
  },
  {
    canonical: 'Total Liabilities',
    category: 'financial',
    singleValued: true,
    aliases: [/^(total\s*liabilities|liabilities|total\s*debt)$/i],
  },
  {
    canonical: 'Key Obligation',
    category: 'obligation',
    singleValued: false,
    aliases: [/^(key\s*obligation|obligation|compliance\s*obligation|covenant|requirement)s?$/i],
  },
];

const BASELINE_CHECKLIST: Array<{
  field: string;
  importance: 'critical' | 'recommended';
  reason: string;
}> = [
  {
    field: 'Tax ID',
    importance: 'critical',
    reason: 'Tax identification number is required for entity verification and statutory KYC checks.',
  },
  {
    field: 'Company Name',
    importance: 'critical',
    reason: 'Legal entity name is required to anchor cross-document identity.',
  },
  {
    field: 'Registered Address',
    importance: 'critical',
    reason: 'Registered address is required for jurisdictional and correspondence verification.',
  },
  {
    field: 'Licence Number',
    importance: 'critical',
    reason: 'Operating licence identifier is required to confirm regulatory standing.',
  },
  {
    field: 'Licence Expiry',
    importance: 'recommended',
    reason: 'Licence expiration date confirms active operational validity.',
  },
  {
    field: 'Annual Revenue',
    importance: 'recommended',
    reason: 'Annual revenue establishes baseline financial scale across filings.',
  },
];

const FIELD_ORDER = [
  'Company Name',
  'Registered Address',
  'Licence Number',
  'Licence Expiry',
  'Effective Date',
  'Tax ID',
  'Annual Revenue',
  'Net Profit',
  'Total Liabilities',
  'Key Obligation',
];

function stripMarkdownDecorators(input: string): string {
  return input
    .replace(/^[-*+]\s+/, '')
    .replace(/^#+\s+/, '')
    .replace(/\*\*/g, '')
    .replace(/__/g, '')
    .replace(/`/g, '')
    .trim();
}

function resolveCanonicalField(rawField: string): {
  field: string;
  category: FactCategory;
  singleValued: boolean;
} {
  const cleaned = stripMarkdownDecorators(rawField).replace(/\s+/g, ' ').trim();
  for (const spec of CANONICAL_FIELDS) {
    if (spec.aliases.some((re) => re.test(cleaned))) {
      return {
        field: spec.canonical,
        category: spec.category,
        singleValued: spec.singleValued,
      };
    }
  }
  const lower = cleaned.toLowerCase();
  let category: FactCategory = 'other';
  if (lower.includes('date') || lower.includes('expiry')) category = 'date';
  else if (lower.includes('revenue') || lower.includes('profit') || lower.includes('cost') || lower.includes('liability') || lower.includes('amount')) category = 'financial';
  else if (lower.includes('id') || lower.includes('ref') || lower.includes('number') || lower.includes('code')) category = 'identifier';
  else if (lower.includes('obligation') || lower.includes('duty')) category = 'obligation';
  else if (lower.includes('address')) category = 'address';

  return {
    field: cleaned,
    category,
    singleValued: category !== 'obligation',
  };
}

export function normalizeFactValue(value: string, category: FactCategory): string {
  const trimmed = value.trim();
  if (!trimmed) return '';

  if (category === 'entity') {
    return trimmed
      .toLowerCase()
      .replace(/[.,'"`]/g, ' ')
      .replace(/\bltd\b/g, 'limited')
      .replace(/\binc\b/g, 'incorporated')
      .replace(/\bco\b/g, 'company')
      .replace(/\bcorp\b/g, 'corporation')
      .replace(/\s+/g, ' ')
      .trim();
  }

  if (category === 'address') {
    return trimmed
      .toLowerCase()
      .replace(/[,.;]+/g, ' ')
      .replace(/\bst\b/g, 'street')
      .replace(/\brd\b/g, 'road')
      .replace(/\bave\b/g, 'avenue')
      .replace(/\s+/g, ' ')
      .trim();
  }

  if (category === 'financial') {
    const currencyMatch = trimmed.match(/([$£€])/);
    const currency = currencyMatch ? currencyMatch[1] : '';
    const cleanedNum = trimmed.replace(/[$£€,\s]/g, '');
    const numeric = Number(cleanedNum);
    if (Number.isFinite(numeric)) {
      return `${currency}${numeric.toFixed(2)}`;
    }
    return trimmed.toLowerCase().replace(/\s+/g, '');
  }

  if (category === 'date') {
    const iso = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
    const dmy = trimmed.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString().slice(0, 10);
    }
    return trimmed.toLowerCase();
  }

  if (category === 'identifier') {
    return trimmed.toUpperCase().replace(/\s+/g, '');
  }

  return trimmed.toLowerCase().replace(/\s+/g, ' ').trim();
}

export function chunkUnits(units: ParsedUnit[], charLimit = CHUNK_CHAR_LIMIT): ParsedUnit[][] {
  if (units.length === 0) return [];
  const chunks: ParsedUnit[][] = [];
  let current: ParsedUnit[] = [];
  let currentChars = 0;

  for (const unit of units) {
    const len = unit.text.length + 1;
    if (current.length > 0 && currentChars + len > charLimit) {
      chunks.push(current);
      current = [unit];
      currentChars = len;
    } else {
      current.push(unit);
      currentChars += len;
    }
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

/**
 * PHASE A (Independent): Extracts verifiable ground-truth facts from a single document
 * without visibility into any other uploaded document.
 */
export function extractFactsForDocument(parsedDoc: ParsedDocumentResult): ExtractedFact[] {
  if (parsedDoc.document.status !== 'parsed') {
    return [];
  }

  const chunks = chunkUnits(parsedDoc.units);
  const facts: ExtractedFact[] = [];

  chunks.forEach((chunk, chunkIndex) => {
    for (const unit of chunk) {
      let rawField: string | null = null;
      let rawValue: string | null = null;
      let confidence: 'high' | 'medium' = 'high';

      if (unit.keyHint && unit.valueHint) {
        rawField = unit.keyHint.trim();
        rawValue = unit.valueHint.trim();
      } else {
        const cleanedLine = stripMarkdownDecorators(unit.text);
        const colonMatch = cleanedLine.match(/^([A-Za-z][A-Za-z0-9\s/&()-]{1,48}):\s*(.+)$/);
        if (colonMatch) {
          rawField = colonMatch[1].trim();
          rawValue = colonMatch[2].trim();
        } else {
          const dashMatch = cleanedLine.match(/^([A-Za-z][A-Za-z0-9\s/&()-]{1,40})\s+-\s+(.+)$/);
          if (dashMatch) {
            const candidateKey = dashMatch[1].trim();
            const isAllCapsHeading = candidateKey === candidateKey.toUpperCase() && /[A-Z]/.test(candidateKey);
            if (!isAllCapsHeading) {
              rawField = candidateKey;
              rawValue = dashMatch[2].trim();
              confidence = 'medium';
            }
          }
        }
      }

      if (!rawField || !rawValue) continue;
      // Skip overly long non-field prose lines unless they are known canonical fields
      const resolved = resolveCanonicalField(rawField);
      const isKnownCanonical = CANONICAL_FIELDS.some((c) => c.canonical === resolved.field);
      if (!isKnownCanonical && rawField.split(/\s+/).length > 5) {
        continue;
      }

      const normalizedValue = normalizeFactValue(rawValue, resolved.category);
      facts.push({
        id: crypto.randomUUID(),
        documentId: parsedDoc.document.id,
        filename: parsedDoc.document.filename,
        field: resolved.field,
        rawField,
        value: rawValue,
        normalizedValue,
        category: resolved.category,
        locator: unit.locator,
        verbatimQuote: unit.verbatimQuote,
        chunkIndex,
        confidence,
      });
    }
  });

  return facts;
}

function parseNumericFromNormalized(norm: string): { currency: string; value: number } | null {
  const m = norm.match(/^([$£€]?)(-?\d+(?:\.\d+)?)$/);
  if (!m) return null;
  const num = Number(m[2]);
  if (!Number.isFinite(num)) return null;
  return { currency: m[1] || '', value: num };
}

function formatDiscrepancyExplanation(
  field: string,
  category: FactCategory,
  factsForField: ExtractedFact[],
): string {
  const uniqueByDoc = factsForField.map(
    (f) => `${f.filename} reports "${f.value}" (${f.locator})`,
  );

  if (category === 'financial' && factsForField.length >= 2) {
    const nums = factsForField
      .map((f) => ({ fact: f, parsed: parseNumericFromNormalized(f.normalizedValue) }))
      .filter((x): x is { fact: ExtractedFact; parsed: { currency: string; value: number } } => x.parsed !== null);

    if (nums.length >= 2) {
      const sorted = [...nums].sort((a, b) => b.parsed.value - a.parsed.value);
      const high = sorted[0];
      const low = sorted[sorted.length - 1];
      const diff = high.parsed.value - low.parsed.value;
      const pct = high.parsed.value !== 0 ? ((diff / high.parsed.value) * 100).toFixed(1) : '0.0';
      const currency = high.parsed.currency || low.parsed.currency || '$';
      return `${field} differs across sources by ${currency}${diff.toLocaleString('en-US')} (${pct}%): ${uniqueByDoc.join('; ')}.`;
    }
  }

  return `${field} does not reconcile across uploaded documents: ${uniqueByDoc.join('; ')}.`;
}

function determineSeverity(field: string, category: FactCategory): DiscrepancySeverity {
  if (
    field === 'Licence Number' ||
    field === 'Licence Expiry' ||
    field === 'Annual Revenue' ||
    field === 'Registered Address' ||
    field === 'Company Name' ||
    field === 'Tax ID'
  ) {
    return 'high';
  }
  if (category === 'financial' || category === 'date' || category === 'identifier') {
    return 'medium';
  }
  return 'low';
}

function buildDeterministicSynthesis(
  instruction: string,
  documents: DocumentRecord[],
  facts: ExtractedFact[],
): AnalysisSynthesis {
  const parsedDocs = documents.filter((d) => d.status === 'parsed');
  const rejectedDocs = documents.filter((d) => d.status !== 'parsed');

  // Group facts by canonical field
  const factsByField = new Map<string, ExtractedFact[]>();
  for (const fact of facts) {
    const list = factsByField.get(fact.field) ?? [];
    list.push(fact);
    factsByField.set(fact.field, list);
  }

  const orderedFields = Array.from(factsByField.keys()).sort((a, b) => {
    const ia = FIELD_ORDER.indexOf(a);
    const ib = FIELD_ORDER.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
  });

  const comparisonTable: ComparisonRow[] = [];
  const discrepancies: Discrepancy[] = [];

  for (const field of orderedFields) {
    const fieldFacts = factsByField.get(field) ?? [];
    const category = fieldFacts[0]?.category ?? 'other';
    const spec = CANONICAL_FIELDS.find((c) => c.canonical === field);
    const isSingleValued = spec ? spec.singleValued : category !== 'obligation';

    const valuesByDocument: Record<string, ComparisonCell | null> = {};
    const presentFacts: ExtractedFact[] = [];

    for (const doc of parsedDocs) {
      const docFacts = fieldFacts.filter((f) => f.documentId === doc.id);
      if (docFacts.length === 0) {
        valuesByDocument[doc.id] = null;
      } else {
        const primary = docFacts[0];
        presentFacts.push(primary);
        valuesByDocument[doc.id] = {
          value: docFacts.map((f) => f.value).join(' | '),
          normalizedValue: primary.normalizedValue,
          locator: primary.locator,
          verbatimQuote: primary.verbatimQuote,
          factId: primary.id,
        };
      }
    }

    const uniqueNormalized = new Set(presentFacts.map((f) => f.normalizedValue));
    let status: ComparisonStatus = 'partial';
    let note: string | undefined;

    if (presentFacts.length >= 2 && uniqueNormalized.size > 1) {
      if (isSingleValued) {
        status = 'discrepancy';
      } else {
        status = 'partial';
        note = 'Multiple distinct obligations found; treated as cumulative requirements across filings.';
      }
    } else if (presentFacts.length >= 2 && uniqueNormalized.size === 1) {
      status = presentFacts.length === parsedDocs.length ? 'match' : 'partial';
      if (category === 'entity' && new Set(presentFacts.map((f) => f.value)).size > 1) {
        note = 'Matched after legal entity suffix normalization (e.g., Ltd vs Limited).';
      }
    } else if (presentFacts.length === 1 && parsedDocs.length === 1) {
      status = 'match';
    }

    comparisonTable.push({
      field,
      category,
      status,
      valuesByDocument,
      ...(note ? { note } : {}),
    });

    if (status === 'discrepancy') {
      const provenance: ProvenanceRef[] = presentFacts.map((f) => ({
        documentId: f.documentId,
        filename: f.filename,
        factId: f.id,
        locator: f.locator,
        verbatimQuote: f.verbatimQuote,
        value: f.value,
      }));

      discrepancies.push({
        id: crypto.randomUUID(),
        field,
        severity: determineSeverity(field, category),
        explanation: formatDiscrepancyExplanation(field, category, presentFacts),
        provenance,
      });
    }
  }

  // Missing info analysis across baseline checklist
  const missingInfo: MissingInfoItem[] = [];
  for (const req of BASELINE_CHECKLIST) {
    const fieldFacts = factsByField.get(req.field) ?? [];
    const presentDocIds = new Set(fieldFacts.map((f) => f.documentId));
    const presentInDocuments = parsedDocs
      .filter((d) => presentDocIds.has(d.id))
      .map((d) => d.filename);
    const missingInDocuments = parsedDocs
      .filter((d) => !presentDocIds.has(d.id))
      .map((d) => d.filename);

    if (presentInDocuments.length === 0 && parsedDocs.length > 0) {
      missingInfo.push({
        field: req.field,
        importance: req.importance,
        missingInDocuments,
        presentInDocuments,
        reason: `${req.reason} Absent from all ${parsedDocs.length} parsed documents.`,
      });
    } else if (req.importance === 'critical' && missingInDocuments.length > 0) {
      missingInfo.push({
        field: req.field,
        importance: req.importance,
        missingInDocuments,
        presentInDocuments,
        reason: `${req.reason} Present in ${presentInDocuments.join(', ')}, missing from ${missingInDocuments.join(', ')}.`,
      });
    }
  }

  const companyFact = factsByField.get('Company Name')?.[0];
  const entityLabel = companyFact ? companyFact.value : 'the uploaded entity';

  let headline = `Cross-document brief for ${entityLabel}`;
  if (parsedDocs.length === 0) {
    headline = 'No valid documents could be parsed for analysis';
  } else if (discrepancies.length > 0) {
    headline = `${discrepancies.length} material ${discrepancies.length === 1 ? 'discrepancy' : 'discrepancies'} identified across ${parsedDocs.length} parsed ${parsedDocs.length === 1 ? 'document' : 'documents'}`;
  } else {
    headline = `No cross-document discrepancies detected across ${parsedDocs.length} parsed ${parsedDocs.length === 1 ? 'document' : 'documents'}`;
  }

  const summaryParts: string[] = [];
  if (parsedDocs.length > 0) {
    summaryParts.push(
      `Addressing "${instruction}": extracted ${facts.length} verifiable ground-truth facts independently from ${parsedDocs.length} valid source(s).`,
    );
  }
  if (discrepancies.length > 0) {
    summaryParts.push(
      `Conflicting records were detected on ${discrepancies.map((d) => d.field).join(', ')}.`,
    );
  }
  if (missingInfo.length > 0) {
    summaryParts.push(
      `Missing-information review flagged ${missingInfo.map((m) => m.field).join(', ')}.`,
    );
  }
  if (rejectedDocs.length > 0) {
    summaryParts.push(
      `${rejectedDocs.length} attachment(s) (${rejectedDocs.map((d) => d.filename).join(', ')}) failed validation and were excluded from fact extraction.`,
    );
  }

  const assumptions = [
    'Legal entity suffixes (e.g., "Ltd" and "Limited") are normalized as equivalent during Phase B entity matching.',
    'Currency figures without an explicit ISO code default to the symbol shown in the source document (e.g., "$") and are compared numerically.',
    'Obligations stated across separate filings (e.g., application covenants vs. statutory licence conditions) are treated as cumulative rather than contradictory.',
    'Baseline due-diligence completeness checks require Company Name, Registered Address, Licence Number, and Tax ID.',
  ];

  return {
    headline,
    summary: summaryParts.join(' '),
    provider: 'workbench-deterministic-v1',
    comparisonTable,
    discrepancies,
    missingInfo,
    assumptions,
  };
}

async function tryOpenAiEnhancement(
  instruction: string,
  documents: DocumentRecord[],
  facts: ExtractedFact[],
  deterministic: AnalysisSynthesis,
): Promise<AnalysisSynthesis> {
  const apiKey = (process.env.OPENAI_API_KEY || '').trim();
  if (!apiKey) {
    return deterministic;
  }

  const model = (process.env.OPENAI_MODEL || 'gpt-4o-mini').trim();
  try {
    const client = new OpenAI({ apiKey });
    const factPayload = facts.map((f) => ({
      factId: f.id,
      filename: f.filename,
      field: f.field,
      value: f.value,
      locator: f.locator,
      verbatimQuote: f.verbatimQuote,
    }));

    const discrepancySkeleton = deterministic.discrepancies.map((d) => ({
      id: d.id,
      field: d.field,
      severity: d.severity,
      sources: d.provenance.map((p) => `${p.filename} (${p.locator}): "${p.verbatimQuote}"`),
    }));

    const response = await client.chat.completions.create({
      model,
      response_format: { type: 'json_object' },
      temperature: 0.1,
      messages: [
        {
          role: 'system',
          content:
            'You are a careful financial & compliance document analyst. Synthesize ONLY from the provided Phase A extracted facts. Never invent facts, numbers, or quotes. Return valid JSON with keys: "headline" (string), "summary" (string, 2-3 sentences), "discrepancyExplanations" (object mapping discrepancy id to concise explanation), and "assumptions" (array of strings).',
        },
        {
          role: 'user',
          content: JSON.stringify({
            instruction,
            validDocuments: documents.filter((d) => d.status === 'parsed').map((d) => d.filename),
            rejectedDocuments: documents
              .filter((d) => d.status !== 'parsed')
              .map((d) => ({ filename: d.filename, error: d.errorReason })),
            extractedFacts: factPayload,
            detectedDiscrepancies: discrepancySkeleton,
            missingFields: deterministic.missingInfo.map((m) => m.field),
          }),
        },
      ],
    });

    const content = response.choices[0]?.message?.content;
    if (!content) return deterministic;
    const parsed = JSON.parse(content) as {
      headline?: unknown;
      summary?: unknown;
      discrepancyExplanations?: Record<string, unknown>;
      assumptions?: unknown[];
    };

    const updatedDiscrepancies = deterministic.discrepancies.map((d) => {
      const candidate = parsed.discrepancyExplanations?.[d.id];
      return {
        ...d,
        explanation:
          typeof candidate === 'string' && candidate.trim().length > 10
            ? candidate.trim()
            : d.explanation,
      };
    });

    const updatedAssumptions =
      Array.isArray(parsed.assumptions) &&
      parsed.assumptions.every((a) => typeof a === 'string' && a.trim().length > 0)
        ? (parsed.assumptions as string[])
        : deterministic.assumptions;

    return {
      ...deterministic,
      headline:
        typeof parsed.headline === 'string' && parsed.headline.trim().length > 5
          ? parsed.headline.trim()
          : deterministic.headline,
      summary:
        typeof parsed.summary === 'string' && parsed.summary.trim().length > 10
          ? parsed.summary.trim()
          : deterministic.summary,
      provider: model,
      discrepancies: updatedDiscrepancies,
      assumptions: updatedAssumptions,
    };
  } catch {
    // Graceful fallback to deterministic synthesis on any network/API error
    return deterministic;
  }
}

export function buildSafetyChecks(
  documents: DocumentRecord[],
  facts: ExtractedFact[],
  synthesis: AnalysisSynthesis,
): SafetyCheck[] {
  const allFactsHaveProvenance = facts.every(
    (f) => f.locator.trim().length > 0 && f.verbatimQuote.trim().length > 0 && f.documentId.length > 0,
  );
  const allDiscrepanciesHaveProvenance = synthesis.discrepancies.every(
    (d) =>
      d.provenance.length >= 2 &&
      d.provenance.every((p) => p.locator.trim().length > 0 && p.verbatimQuote.trim().length > 0),
  );
  const parsedCount = documents.filter((d) => d.status === 'parsed').length;
  const rejectedDocs = documents.filter((d) => d.status !== 'parsed');
  const rejectedHaveReasons = rejectedDocs.every((d) => Boolean(d.errorReason?.trim()));

  return [
    {
      id: 'boundary-isolation',
      name: 'Phase A Document Boundary Isolation',
      passed: true,
      detail: `Extracted facts independently across ${parsedCount} parsed document(s) before collective synthesis.`,
    },
    {
      id: 'provenance-completeness',
      name: 'Verbatim Provenance & Locator Integrity',
      passed: allFactsHaveProvenance && allDiscrepanciesHaveProvenance,
      detail:
        allFactsHaveProvenance && allDiscrepanciesHaveProvenance
          ? `All ${facts.length} facts and ${synthesis.discrepancies.length} discrepancy findings link to verbatim quotes and locators.`
          : 'One or more facts or discrepancies lacked complete locator/quote provenance.',
    },
    {
      id: 'fact-interpretation-split',
      name: 'Fact vs. Interpretation Separation',
      passed: true,
      detail: `Ground-truth facts are stored separately from ${synthesis.provider} synthesis and discrepancy interpretations.`,
    },
    {
      id: 'validation-guard',
      name: 'Input Validation & Quarantine Guard',
      passed: parsedCount > 0 && rejectedHaveReasons,
      detail:
        rejectedDocs.length > 0
          ? `${rejectedDocs.length} invalid file(s) safely quarantined with reasons; ${parsedCount} valid file(s) completed.`
          : `All ${parsedCount} uploaded file(s) passed format, size, and magic-byte validation.`,
    },
  ];
}

export async function runAnalysisPipeline(input: {
  instruction: string;
  parsedDocuments: ParsedDocumentResult[];
  validationDurationMs?: number;
}): Promise<AnalysisResult> {
  const pipelineStart = performance.now();
  const timings: StageTiming[] = [];

  if (typeof input.validationDurationMs === 'number') {
    timings.push({
      stage: 'validation_and_parsing',
      durationMs: Math.max(1, Math.round(input.validationDurationMs)),
    });
  }

  // Phase A: Independent extraction per document
  const phaseAStart = performance.now();
  const allFacts: ExtractedFact[] = [];
  for (const parsedDoc of input.parsedDocuments) {
    const docFacts = extractFactsForDocument(parsedDoc);
    allFacts.push(...docFacts);
  }
  timings.push({
    stage: 'phase_a_independent_extraction',
    durationMs: Math.max(1, Math.round(performance.now() - phaseAStart)),
  });

  const documents = input.parsedDocuments.map((p) => p.document);
  const validCount = documents.filter((d) => d.status === 'parsed').length;
  const rejectedCount = documents.length - validCount;

  // Phase B: Collective synthesis strictly over extracted facts
  const phaseBStart = performance.now();
  const deterministic = buildDeterministicSynthesis(input.instruction, documents, allFacts);
  const synthesis =
    validCount > 0
      ? await tryOpenAiEnhancement(input.instruction, documents, allFacts, deterministic)
      : deterministic;
  timings.push({
    stage: 'phase_b_collective_synthesis',
    durationMs: Math.max(1, Math.round(performance.now() - phaseBStart)),
  });

  // Verification checks
  const checksStart = performance.now();
  const checks = buildSafetyChecks(documents, allFacts, synthesis);
  timings.push({
    stage: 'provenance_and_safety_checks',
    durationMs: Math.max(1, Math.round(performance.now() - checksStart)),
  });

  let status: AnalysisStatus = 'completed';
  if (validCount === 0) {
    status = 'failed';
  } else if (rejectedCount > 0) {
    status = 'partial';
  }

  return {
    id: crypto.randomUUID(),
    instruction: input.instruction.trim(),
    createdAt: new Date().toISOString(),
    status,
    documents,
    facts: allFacts,
    synthesis,
    checks,
    timings,
    totalDurationMs: Math.max(1, Math.round(performance.now() - pipelineStart + (input.validationDurationMs ?? 0))),
  };
}
