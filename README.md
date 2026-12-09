# Halcyon Desk — Multi-Document Intelligence Workbench

A full-stack **Multi-Document Intelligence Workbench** that ingests heterogeneous documents (`.pdf`, `.csv`, `.txt`, `.md`), extracts verbatim ground-truth facts independently per source in **Phase A**, and synthesizes cross-document comparisons, discrepancies with exact provenance, and missing-information reports in **Phase B** — persisted in SQLite and presented in an editorial dark analytics interface.

---

## Quick Start

### 1. Prerequisites
- Node.js 22+ (tested on Node.js v24.22.1)
- npm 10+

### 2. Install Dependencies & Environment
```bash
npm run install:all
```

Create `server/.env` from `.env.example` (if not already present):
```bash
cp .env.example server/.env
```
Environment variables:
- `PORT=4000`
- `CLIENT_ORIGIN=http://localhost:5173`
- `OPENAI_API_KEY=` *(optional — leave blank to use `workbench-deterministic-v1` zero-key local synthesis)*
- `OPENAI_MODEL=gpt-4o-mini`
- `MAX_FILE_SIZE_MB=10`

### 3. Generate Synthetic Sample Fixtures
```bash
npm run seed:docs
```
Generates 4 synthetic fixtures for fictional company **Northstar Logistics** in `sample-docs/`:
- `01_northstar_application.txt`
- `02_northstar_financials_fy2025.csv`
- `03_northstar_licence_certificate.pdf` (valid binary PDF 1.4 with computed `xref` offsets)
- `04_unsupported_attachment.xyz` (demonstrates graceful partial-success rejection)

### 4. Run Automated Tests & Production Builds
```bash
npm test
npm run build
```

### 5. Run Development Servers
In two terminals:
```bash
npm run dev:server   # Express API on http://localhost:4000
npm run dev:client   # Vite React UI on http://localhost:5173
```

---

## Architecture

### Two-Phase Isolated Analysis Pipeline

```
Uploaded Files ─▶ [Validation & Parsers] ─▶ [Phase A: Independent Extraction] ─▶ [Phase B: Collective Synthesis] ─▶ [SQLite Filing]
                   - Extension allow-list    - Strictly per-document scope         - Operates ONLY on Phase A facts  - Transactional write
                   - Magic-byte %PDF- check  - Safe 3,500-char chunking            - Comparison table + normalization  - analyses, documents,
                   - Null-byte guard         - Exact locator + verbatimQuote       - Discrepancies w/ provenance       extracted_facts
```

1. **Validation & Modular Parsing (`server/src/pipeline/parsers.ts`)**:
   - Sanitizes filenames, validates extension allow-list (`.pdf`, `.csv`, `.txt`, `.md`), rejects 0-byte or oversized files, enforces `%PDF-` magic-byte headers for PDFs, and blocks null-byte binary payloads disguised as text/CSV/MD.
   - Preserves source locators (`page P, line L` for PDF, `row R` / `row R, col C` for CSV, `line L` for TXT/MD).
   - Invalid files are quarantined with explicit `errorReason` while valid files continue (`partial` status). If all files fail, `POST /api/analyses` returns `422 Unprocessable Entity`.

2. **Phase A — Independent Extraction (`extractFactsForDocument`)**:
   - Processes each parsed document in isolation with zero visibility into other documents.
   - Splits large documents into ~3,500-character unit chunks while preserving `chunkIndex` and exact `locator` + `verbatimQuote`.
   - Canonicalizes field aliases (e.g., `Revenue` / `Annual Revenue`, `License Number` / `Licence Number`) and normalizes values per category (`entity`, `address`, `financial`, `date`, `identifier`, `obligation`).

3. **Phase B — Collective Synthesis (`buildDeterministicSynthesis` / optional OpenAI JSON)**:
   - Operates strictly over Phase A `ExtractedFact[]` records — never raw unparsed text.
   - Produces a comparison matrix (`match` / `discrepancy` / `partial`), discrepancy cards with mandatory non-empty `ProvenanceRef[]`, missing-information baseline checks (e.g., `Tax ID`), and explicit assumptions.
   - Supports optional OpenAI `json_object` refinement when `OPENAI_API_KEY` is configured, falling back deterministically to `workbench-deterministic-v1` on missing key or API errors.

### Relational SQLite Schema (`server/src/db/database.ts`)

Uses `better-sqlite3` (with automatic fallback to Node's built-in `node:sqlite` `DatabaseSync` on Windows hosts where Application Control blocks unsigned native `.node` addons) in WAL mode with `PRAGMA foreign_keys = ON` (`:memory:` when `NODE_ENV=test`):
- **`analyses`**: `id`, `instruction`, `status`, `headline`, `summary`, `provider`, `synthesis_json`, `checks_json`, `timings_json`, `total_duration_ms`, `created_at`
- **`documents`**: `id`, `analysis_id` (FK), `filename`, `original_name`, `mime_type`, `file_type`, `size_bytes`, `status`, `error_reason`, `unit_count`, `chunk_count`, `sha256`
- **`extracted_facts`**: `id`, `analysis_id` (FK), `document_id` (FK), `filename`, `field`, `raw_field`, `value`, `normalized_value`, `category`, `locator`, `verbatim_quote`, `chunk_index`, `confidence`

---

## Assumptions

- **Entity Equivalence**: Corporate legal suffixes (`Ltd` vs `Limited`, `Inc` vs `Incorporated`, `Co` vs `Company`, `Corp` vs `Corporation`) are normalized as equivalent in Phase B entity matching.
- **Currency Normalization**: Monetary values are normalized numerically alongside their currency symbol (`$`, `£`, `€`) when present.
- **Cumulative Obligations**: Distinct `Key Obligation` entries across separate filings (e.g., application safety audit vs. statutory liability coverage) are treated as cumulative covenants rather than contradictory single-valued fields.
- **Baseline Completeness**: Due-diligence completeness checks expect `Company Name`, `Registered Address`, `Licence Number`, `Tax ID` (critical) plus `Licence Expiry` and `Annual Revenue` (recommended).

---

## Completed Functionality

- Multi-file drag-and-drop & chip intake (up to 10 files, 10 MB/file)
- Starter instruction cards (`01`–`04`) and custom instruction bar
- Two-phase isolated extraction & collective synthesis pipeline with optional OpenAI JSON enhancement + deterministic fallback
- Halcyon dark editorial UI (`Newsreader`, `Inter`, `JetBrains Mono`) with KPI strip, Comparison Table, Discrepancy provenance cards, Extracted Facts filterable table, Missing Info report, and collapsible `NOTES ON THIS ANALYSIS` audit drawer
- Partial-success quarantine and clear rejection diagnostics
- Clipboard export in Markdown, Comparison CSV, and full JSON payload with toast feedback
- Persistent SQLite filing and `FILED (count)` slide-over history drawer
- Automated Vitest suite covering validation, genuine PDF parsing, chunking, entity normalization, provenance preservation, SQLite round-trip, and REST endpoints

---

## Known Limitations

- **Scanned / Image-Only PDFs**: `pdf-parse` extracts embedded text streams only; image-only PDFs without an embedded text layer are rejected cleanly rather than OCR'd.
- **Unstructured Narrative Prose**: Deterministic Phase A extraction relies on structured key-value lines, CSV columns, and labelled patterns; dense unstructured prose benefits from enabling `OPENAI_API_KEY` or adding an LLM Phase A extractor.
- **Single-Host SQLite**: Local SQLite storage is ideal for single-instance workbench deployments rather than multi-region horizontal write scaling.
- **Windows Native Addon Policy**: On Windows machines enforcing Smart App Control / WDAC over unsigned `.node` binaries, `@rollup/wasm-node` (or WASM Rollup) is required for Vite/Vitest and `node:sqlite` provides the SQLite runtime fallback.

---

## Security Considerations

- **HTTP Hardening**: `helmet` security headers, explicit `cors` origin allow-list (`CLIENT_ORIGIN`), and bounded JSON body limit (`2mb`).
- **Upload Bounds & Sanitization**: `multer.memoryStorage()` capped at 10 files and `MAX_FILE_SIZE_MB` (10 MB) with explicit `MulterError` handling; filenames stripped of directory traversal and unsafe characters.
- **Content Verification**: Extension allow-listing (`.pdf`, `.csv`, `.txt`, `.md`), `%PDF-` magic-byte header verification to block spoofed PDFs, and null-byte detection for text formats.
- **SQL Injection Prevention**: 100% parameterized prepared statements across all SQLite reads and transactional writes.
- **Fact vs. Interpretation Boundary**: Immutable Phase A `ExtractedFact` rows are stored and displayed separately from Phase B AI interpretation to prevent hallucinated quotes from masquerading as source evidence.

---

## Productionisation Roadmap

1. **Async Ingestion & Object Storage**: Offload file uploads to encrypted S3/GCS buckets and process Phase A/B jobs via a durable queue (BullMQ / Cloud Tasks) with WebSocket or SSE progress updates.
2. **OCR & Layout-Aware Parsing**: Integrate Document AI / Textract for scanned PDFs and multi-column tables while keeping bounding-box page locators.
3. **Database & Multi-Tenancy**: Migrate from SQLite to managed PostgreSQL with row-level tenant isolation, RBAC authentication (OIDC/JWT), and encrypted audit logs.
4. **Observability & Evaluation**: Emit OpenTelemetry traces per pipeline stage, track LLM token/latency budgets, and run continuous regression evals on golden provenance fixtures.

---

## AI Tools Used & Architectural Decisions Disclosure

- **AI Assistant**: Built end-to-end with **Gemini 4 Hydrogen (High)** inside the Antigravity workspace.
- **Key Architectural & Implementation Decisions**:
  1. **Strict Two-Phase Provenance Split**: Designed `extractFactsForDocument` (Phase A) to never see sibling documents, ensuring extracted quotes and locators remain unaltered ground truth even when OpenAI synthesis is enabled in Phase B.
  2. **Zero-Key Deterministic Parity**: Implemented `workbench-deterministic-v1` with canonical field mapping, currency/date/entity normalization (`Ltd` == `Limited`), and numeric delta explanations so the full workbench operates deterministically offline and in CI without API keys.
  3. **Resilient SQLite Adapter**: Added an automatic fallback from `better-sqlite3` to Node 24's built-in `node:sqlite` (`DatabaseSync`) when OS Application Control blocks unsigned `.node` binaries, keeping the same relational schema, foreign keys, and transactional semantics.
  4. **Programmatic PDF 1.4 Fixture Generator**: Built a byte-offset `xref` PDF generator in `server/scripts/generate-sample-docs.ts` so `sample-docs/03_northstar_licence_certificate.pdf` is a genuine binary PDF parsed through `pdf-parse` rather than mocked text.
