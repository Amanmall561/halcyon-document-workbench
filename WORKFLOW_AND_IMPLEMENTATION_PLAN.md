# Workflow & Implementation Plan — Halcyon Desk (Multi-Document Intelligence Workbench)

This document details the runtime processing workflow, architectural boundaries, and phased implementation plan for **Halcyon Desk**, a full-stack Multi-Document Intelligence Workbench built with React 18, TypeScript, Vite, Express, and SQLite.

---

## 1. End-to-End Runtime Workflow

The application enforces a strict **two-phase provenance-preserving pipeline** so ground-truth extracted facts from individual documents can never be contaminated by sibling documents or conflated with AI-generated interpretation.

```mermaid
flowchart TD
    A["User Uploads Files (PDF, CSV, TXT, MD) + Instruction"] --> B["Multer Memory Storage (max 10 files, 10 MB/file)"]
    B --> C["Validation & Modular Parsing (parsers.ts)"]
    C -->|"Unsupported / Empty / Spoofed %PDF- / Null-byte"| D["Quarantine Document (status: rejected | error)"]
    C -->|"Valid Units with Exact Locators"| E["Phase A: Independent Per-Document Extraction (analyzer.ts)"]
    E --> F["Safe Chunking (~3,500 chars) + Canonical Field & Value Normalization"]
    F --> G["Immutable ExtractedFact[] (documentId, locator, verbatimQuote)"]
    G --> H["Phase B: Collective Cross-Document Synthesis"]
    H -->|"OPENAI_API_KEY set"| I["OpenAI JSON Refinement (fact-only input)"]
    H -->|"No key / API error"| J["workbench-deterministic-v1 Fallback"]
    I --> K["Comparison Matrix + Discrepancies + Missing Info + Assumptions"]
    J --> K
    D --> L["Safety & Provenance Verification Checks (4 checks)"]
    K --> L
    L --> M["Transactional SQLite Filing (analyses, documents, extracted_facts)"]
    M --> N["Halcyon Editorial UI (Comparison, Discrepancies, Facts, Missing Info, FILED Drawer)"]
```

### Stage-by-Stage Execution Flow

1. **Client Intake & Staging (`client/src/App.tsx`, `client/src/api/client.ts`)**
   - User enters an analysis instruction or selects one of four `TODAY'S DESK` starter cards (`01`–`04`).
   - Multi-file drag-and-drop or `+ Add Files` stages up to 10 files as removable chips displaying filename and KB size.
   - `POST /api/analyses` submits `multipart/form-data` (`instruction` + `files[]`) through Vite's `/api` proxy (`http://localhost:5173` -> `http://localhost:4000`).

2. **Upload Guard, Validation & Modular Parsing (`server/src/routes/analyses.ts`, `server/src/pipeline/parsers.ts`)**
   - `MulterError` middleware handles `LIMIT_FILE_SIZE` and `LIMIT_FILE_COUNT` cleanly with HTTP `400`.
   - `parseUploadedDocument` sanitizes filenames (`sanitizeFilename`), computes SHA-256 hashes, enforces extension allow-listing (`.pdf`, `.csv`, `.txt`, `.md`), rejects 0-byte or oversized files, verifies `%PDF-` magic-byte headers on PDFs, and rejects null-byte binary payloads disguised as text/CSV/MD.
   - **Locator preservation**:
     - `.txt` / `.md`: `line <N>`
     - `.csv`: `row <R>` (key-value layout) or `row <R>, col <Header>` (tabular layout) via `csv-parse/sync`
     - `.pdf`: `page <P>, line <L>` via `pdf-parse` (copied into an unpooled `Uint8Array` so `pdf.js` never reads Node's shared `Buffer` pool slab)
   - Invalid files are marked `rejected` or `error` with an explicit `errorReason`. If all files fail, the API returns HTTP `422`. If at least one valid file remains, the pipeline continues (`status: 'partial'`).

3. **Phase A — Independent Per-Document Extraction (`extractFactsForDocument`)**
   - Processes each parsed document strictly in isolation with zero access to other documents.
   - `chunkUnits` partitions large documents into chunks up to `CHUNK_CHAR_LIMIT = 3500` characters while tagging `chunkIndex`.
   - Extracts key-value pairs (skipping all-caps document title headings in dash-separated lines), canonicalizes aliases (e.g., `License Number` -> `Licence Number`, `Revenue` -> `Annual Revenue`), and computes `normalizedValue`:
     - `entity`: normalizes legal suffixes (`Ltd` == `Limited`, `Inc` == `Incorporated`, `Co` == `Company`, `Corp` == `Corporation`)
     - `financial`: normalizes currency symbols (`$`, `£`, `€`) and numeric precision
     - `date`: normalizes ISO / `DD/MM/YYYY` / parsed dates to `YYYY-MM-DD`
     - `address` & `identifier`: standardized whitespace/casing

4. **Phase B — Collective Synthesis (`buildDeterministicSynthesis` & `tryOpenAiEnhancement`)**
   - Operates exclusively over Phase A `ExtractedFact[]` records.
   - Builds `comparisonTable` rows (`match`, `discrepancy`, `partial`), treating `Key Obligation` as cumulative rather than mutually contradictory.
   - Builds `discrepancies` with severity (`high`, `medium`, `low`), numeric/percentage delta explanations, and mandatory `ProvenanceRef[]` (`documentId`, `filename`, `factId`, `locator`, `verbatimQuote`, `value`).
   - Evaluates `BASELINE_CHECKLIST` (`Tax ID`, `Company Name`, `Registered Address`, `Licence Number`, `Licence Expiry`, `Annual Revenue`) to surface `missingInfo`.
   - When `OPENAI_API_KEY` is configured, `tryOpenAiEnhancement` refines `headline`, `summary`, `assumptions`, and discrepancy explanations using `response_format: { type: 'json_object' }`, falling back transparently to `workbench-deterministic-v1` on any API failure or missing key.

5. **Audit Checks & Transactional SQLite Persistence (`buildSafetyChecks`, `server/src/db/database.ts`)**
   - Evaluates 4 runtime checks: Phase A Document Boundary Isolation, Verbatim Provenance & Locator Integrity, Fact vs. Interpretation Separation, and Input Validation & Quarantine Guard.
   - Records per-stage millisecond timings (`validation_and_parsing`, `phase_a_independent_extraction`, `phase_b_collective_synthesis`, `provenance_and_safety_checks`).
   - Persists `analyses`, `documents`, and `extracted_facts` in a single atomic transaction with foreign keys (`ON DELETE CASCADE`) and parameterized queries (`better-sqlite3` primary with `node:sqlite` `DatabaseSync` fallback when OS policy blocks unsigned `.node` addons).

6. **Results Workspace & History Filing (`client/src/App.tsx`)**
   - Displays KPI strip, `AI INTERPRETATION` / `PARTIAL` badges, 4-tab view (`Comparison Table`, `Discrepancies`, `Extracted Facts` with document filter, `Missing Info`), collapsible `NOTES ON THIS ANALYSIS` audit drawer, right-hand context rail (`DOCUMENTS DRAWN ON`, `FACT VS. INTERPRETATION`, `WHAT WAS ASSUMED`), Markdown/CSV/JSON clipboard copy actions with toast feedback, and the slide-over `FILED (count)` history drawer backed by `GET /api/analyses` and `GET /api/analyses/:id`.

---

## 2. Detailed Phased Implementation Plan

| Phase | Milestone | Key Deliverables | Verification Gate |
|---|---|---|---|
| **Phase 1** | Repository & Shared Contracts | `package.json`, `.env.example`, `.gitignore`, `shared/types.ts` | Clean TS contracts shared by server and client |
| **Phase 2** | Backend Core, DB & Fixtures | `server/src/db/database.ts`, `server/src/pipeline/parsers.ts`, `server/scripts/generate-sample-docs.ts`, `sample-docs/` (4 Northstar Logistics fixtures incl. binary PDF 1.4) | `npm run seed:docs` generates valid `.txt`, `.csv`, `.pdf`, `.xyz` fixtures |
| **Phase 3** | Two-Phase Pipeline & REST API | `server/src/pipeline/analyzer.ts`, `server/src/routes/analyses.ts`, `server/src/index.ts`, `server/.env` | `tsc` compiles cleanly; `/api/health` and `/api/analyses` wired with `helmet`, `cors`, `multer` |
| **Phase 4** | Automated Verification Suite | `server/src/__tests__/pipeline.test.ts`, `server/vitest.config.ts` | `npm test` passes 5/5 tests (rejection guards, PDF parsing, chunking, entity normalization, provenance, SQLite round-trip, HTTP integration) |
| **Phase 5** | Halcyon Editorial Dark UI | `client/index.html`, `client/vite.config.ts`, `client/src/styles/app.css`, `client/src/api/client.ts`, `client/src/App.tsx`, `client/src/main.tsx` | `npm run build` compiles server (`tsc`) and client (`tsc && vite build`) with zero errors |
| **Phase 6** | Documentation & Workflow Plan | `README.md`, `WORKFLOW_AND_IMPLEMENTATION_PLAN.md` | Docs match implemented code, schema, security posture, and run steps |
| **Phase 7** | Live End-to-End Smoke Test | Running servers on `:4000` and `:5173`; live `curl` multipart upload of all 4 `sample-docs/` files | `200 OK` on `/api/health` and proxy; `201` `partial` result with 5 verified discrepancies, `Tax ID` missing flag, and SQLite persistence |

---

## 3. Environment-Specific Engineering Resolutions

During implementation and verification on Windows, the following concrete engineering adjustments were made:
1. **Unpooled `Uint8Array` for `pdf-parse`**: Node.js allocates small `Buffer` instances from a shared 8 KB memory pool (`byteOffset > 0`), causing `pdf.js` (`pdf-parse`) to read pre-offset slab bytes (`bad XRef entry`). Copying into `new Uint8Array(buffer)` guarantees `byteOffset === 0` and clean PDF extraction.
2. **SQLite Driver Resilience (`better-sqlite3` -> `node:sqlite`)**: `server/src/db/database.ts` uses `better-sqlite3` by default and automatically falls back to Node 24's built-in `node:sqlite` (`DatabaseSync`) if Windows Application Control blocks unsigned `.node` binaries (`ERR_DLOPEN_FAILED`), preserving identical relational schema, WAL mode, foreign keys, and transactional writes.
3. **WASM Rollup Alias (`@rollup/wasm-node`)**: Both `server/package.json` and `client/package.json` alias `rollup` to `@rollup/wasm-node` so Vitest and Vite run cleanly in environments where native `.node` binaries are restricted.
4. **Heading Filter in Dash Extraction**: `extractFactsForDocument` ignores all-caps document title headers (e.g., `NORTHSTAR LOGISTICS - APPLICATION FORM (SYNTHETIC)`) during dash-pattern matching so title banners do not generate false-positive cross-document discrepancies.

---

## 4. API & Persistence Contract Summary

- **`GET /api/health`**: Returns service status, active AI provider (`workbench-deterministic-v1` or configured `OPENAI_MODEL`), and UTC timestamp.
- **`POST /api/analyses`**: Accepts multipart `instruction` + up to 10 `files` (10 MB/file). Returns `201` (`AnalysisResult`) on `completed`/`partial`, `400` on missing instruction/files or Multer limit violations, and `422` when all uploaded files fail validation.
- **`GET /api/analyses`**: Returns up to 50 recent `AnalysisSummaryItem` records ordered by `created_at DESC`.
- **`GET /api/analyses/:id`**: Returns full `AnalysisResult` hydrated from `analyses`, `documents`, and `extracted_facts`, or `404` if not found.
