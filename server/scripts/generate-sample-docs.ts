import fs from 'node:fs';
import path from 'node:path';

function escapePdfText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/**
 * Builds a minimal, standards-compliant PDF 1.4 binary with dynamically computed
 * xref byte offsets so pdf-parse extracts each line cleanly.
 */
function buildPdf14(lines: string[]): Buffer {
  const streamCommands: string[] = ['BT', '/F1 11 Tf', '50 740 Td', '16 TL'];
  lines.forEach((line, index) => {
    const escaped = escapePdfText(line);
    if (index === 0) {
      streamCommands.push(`(${escaped}) Tj`);
    } else {
      streamCommands.push(`T* (${escaped}) Tj`);
    }
  });
  streamCommands.push('ET');
  const contentStream = `${streamCommands.join('\n')}\n`;
  const contentLength = Buffer.byteLength(contentStream, 'utf8');

  const objects: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${contentLength} >>\nstream\n${contentStream}endstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];

  const header = '%PDF-1.4\n';
  const chunks: Buffer[] = [Buffer.from(header, 'ascii')];
  let currentOffset = Buffer.byteLength(header, 'ascii');
  const offsets: number[] = [];

  for (const obj of objects) {
    offsets.push(currentOffset);
    const buf = Buffer.from(obj, 'utf8');
    chunks.push(buf);
    currentOffset += buf.length;
  }

  const xrefOffset = currentOffset;
  const xrefLines: string[] = [
    'xref',
    `0 ${objects.length + 1}`,
    '0000000000 65535 f ',
  ];

  for (const offset of offsets) {
    xrefLines.push(`${String(offset).padStart(10, '0')} 00000 n `);
  }

  const trailer = [
    ...xrefLines,
    'trailer',
    `<< /Size ${objects.length + 1} /Root 1 0 R >>`,
    'startxref',
    String(xrefOffset),
    '%%EOF',
    '',
  ].join('\n');

  chunks.push(Buffer.from(trailer, 'ascii'));
  return Buffer.concat(chunks);
}

function main(): void {
  const sampleDir = path.resolve(__dirname, '../../sample-docs');
  if (!fs.existsSync(sampleDir)) {
    fs.mkdirSync(sampleDir, { recursive: true });
  }

  const applicationTxt = [
    'NORTHSTAR LOGISTICS - APPLICATION FORM (SYNTHETIC)',
    'Submission Reference: APP-2025-NS-001',
    'Company Name: Northstar Logistics Ltd',
    'Registered Address: 42 Harbour Way, Bristol, BS1 4TR',
    'Licence Number: UK-LOG-88412',
    'Licence Expiry: 2027-06-30',
    'Effective Date: 2025-01-15',
    'Annual Revenue: $4,850,000',
    'Net Profit: $620,000',
    'Key Obligation: Submit quarterly safety compliance audit within 15 days of quarter end',
    '',
  ].join('\n');

  const financialsCsv = [
    'Field,Value,Source_Note',
    'Company Name,Northstar Logistics Ltd,Audited FY2025 header',
    'Registered Address,"18 Queen Square, Bristol, BS1 4NH",Head office billing ledger',
    'Annual Revenue,"$4,210,000",Audited revenue statement',
    'Net Profit,"$590,000",Post-tax net income',
    'Total Liabilities,"$1,140,000",Short and long-term obligations',
    'Licence Number,UK-LOG-88412,Compliance schedule ref',
    '',
  ].join('\n');

  const licencePdfLines = [
    'NORTHSTAR LOGISTICS - STATUTORY OPERATING LICENCE CERTIFICATE',
    'Certificate ID: CERT-UK-2025-88419',
    'Company Name: Northstar Logistics Limited',
    'Registered Address: 42 Harbour Way, Bristol, BS1 4TR',
    'Licence Number: UK-LOG-88419',
    'Licence Expiry: 2025-12-31',
    'Key Obligation: Maintain minimum $2,000,000 public liability coverage',
    'Issued by Regulatory Freight Authority (Synthetic Test Document)',
  ];

  const unsupportedXyz = [
    'UNSUPPORTED_BINARY_WRAPPER_V1',
    'This synthetic .xyz attachment tests graceful validation rejection.',
    '',
  ].join('\n');

  fs.writeFileSync(path.join(sampleDir, '01_northstar_application.txt'), applicationTxt, 'utf8');
  fs.writeFileSync(path.join(sampleDir, '02_northstar_financials_fy2025.csv'), financialsCsv, 'utf8');
  fs.writeFileSync(
    path.join(sampleDir, '03_northstar_licence_certificate.pdf'),
    buildPdf14(licencePdfLines),
  );
  fs.writeFileSync(path.join(sampleDir, '04_unsupported_attachment.xyz'), unsupportedXyz, 'utf8');

  console.log(`Generated 4 synthetic sample documents in ${sampleDir}`);
}

main();
