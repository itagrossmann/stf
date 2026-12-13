import fs from 'node:fs/promises';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

let pdfParseFn = null;
function getPdfParse() {
  if (!pdfParseFn) {
    // Load internal lib directly to avoid pdf-parse's root test-file side effect in ESM
    pdfParseFn = require('pdf-parse/lib/pdf-parse.js');
  }
  return pdfParseFn;
}

export async function extractPdfText(filePath) {
  try {
    const buffer = await fs.readFile(filePath);
    const parse = getPdfParse();
    const result = await parse(buffer);
    return result?.text || '';
  } catch (err) {
    console.warn('[invoiceParser] Could not parse PDF text:', err.message);
    return '';
  }
}

function parseSwedishAmount(raw) {
  if (!raw) return null;
  const cleaned = raw
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, '')
    .replace(/kr|sek/gi, '')
    .replace(/\.(?=\d{3}(?:[,.]|$))/g, '')
    .replace(',', '.');
  const num = Number.parseFloat(cleaned);
  return Number.isFinite(num) && num > 0 && num < 50_000_000 ? Math.round(num * 100) / 100 : null;
}

function normalizeDate(raw) {
  if (!raw) return null;
  const iso = raw.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (iso) {
    const [, y, m, d] = iso;
    return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  }
  const dmy = raw.match(/(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/);
  if (dmy) {
    const [, d, m, y] = dmy;
    return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  }
  return null;
}

export function parseSenderName(fromHeader) {
  if (!fromHeader) return '';
  const match = fromHeader.match(/^"?([^"<]+?)"?\s*<([^>]+)>/);
  if (match) {
    return match[1].trim();
  }
  const emailOnly = fromHeader.replace(/[<>]/g, '').trim();
  const domain = emailOnly.split('@')[1]?.split('.')[0];
  if (domain && domain !== 'gmail' && domain !== 'outlook' && domain !== 'hotmail') {
    return domain.charAt(0).toUpperCase() + domain.slice(1);
  }
  return emailOnly;
}

export function extractInvoiceMetadata({ text = '', subject = '', from = '', filename = '' }) {
  const combined = `${subject}\n${text}`;

  // 1. Invoice number (must contain at least one digit so labels like "Fakturanr" aren't captured)
  const invNumMatch =
    combined.match(/(?:faktura(?:nummer|nr)?|invoice\s*(?:no|number|#)|fakt\.?\s*nr)[:.\s#]*([A-Z0-9-]*\d[A-Z0-9\-/]{1,23})/i) ||
    filename.match(/(?:faktura|invoice)[_\-\s]*([A-Z0-9-]*\d[A-Z0-9\-]{1,19})/i);
  const invoice_number = invNumMatch ? invNumMatch[1].trim() : '';

  // 2. Amount (prefer explicit "Att betala" / "Totalt" / "Summa")
  const amountPatterns = [
    /(?:att\s+betala|belopp\s+att\s+betala|totalt\s+att\s+betala|summa\s+att\s+betala|total\s+due|amount\s+due)[:\s]*([0-9][0-9\s.,]{0,16})(?:\s*(?:kr|sek))?/i,
    /(?:totalt|totalbelopp|summa|total)[:\s]*([0-9][0-9\s.,]{0,16})\s*(?:kr|sek)/i,
    /([0-9]{1,3}(?:[\s\u00a0][0-9]{3})*[.,][0-9]{2})\s*(?:kr|sek)/i,
  ];
  let amount = null;
  for (const rx of amountPatterns) {
    const m = combined.match(rx);
    if (m) {
      const parsed = parseSwedishAmount(m[1]);
      if (parsed !== null) {
        amount = parsed;
        break;
      }
    }
  }

  // 3. VAT / Moms
  const vatMatch = combined.match(/(?:moms|vat)(?:\s*\(\d+%\))?[:\s]*([0-9][0-9\s.,]{0,14})(?:\s*(?:kr|sek))?/i);
  const vat_amount = vatMatch ? parseSwedishAmount(vatMatch[1]) : null;

  // 4. Due date (Förfallodag / Förfallodatum)
  const dueMatch = combined.match(
    /(?:f[öo]rfallodag|f[öo]rfallodatum|betalas\s+senast|att\s+betala\s+senast|due\s+date)[:\s]*(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{4})/i
  );
  const due_date = dueMatch ? normalizeDate(dueMatch[1]) : null;

  // 5. Invoice date
  const dateMatch = combined.match(
    /(?:fakturadatum|fakturadag|invoice\s+date|utskriftsdatum)[:\s]*(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{4})/i
  );
  const invoice_date = dateMatch ? normalizeDate(dateMatch[1]) : null;

  // 6. OCR number
  const ocrMatch = combined.match(/(?:ocr(?:-nummer|-nr)?|betalningsreferens)[:\s#]*([0-9]{4,25})/i);
  const ocr_number = ocrMatch ? ocrMatch[1].trim() : '';

  // 7. Bankgiro / Plusgiro
  let payment_account = '';
  const bgMatch = combined.match(/(?:bankgiro|bg)[:.\s-]*(\d{3,4}[-\s]?\d{4})/i);
  const pgMatch = combined.match(/(?:plusgiro|pg)[:.\s-]*(\d{2,7}[-\s]?\d)/i);
  if (bgMatch) {
    payment_account = `BG ${bgMatch[1].replace(/\s+/g, '-')}`;
  } else if (pgMatch) {
    payment_account = `PG ${pgMatch[1].replace(/\s+/g, '-')}`;
  }

  // 8. Supplier name
  let supplier_name = parseSenderName(from);
  if (!supplier_name && text) {
    const firstNonEmpty = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 2 && l.length < 60 && !/^faktura$/i.test(l));
    if (firstNonEmpty) supplier_name = firstNonEmpty;
  }
  if (!supplier_name && filename) {
    supplier_name = filename.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
  }

  return {
    supplier_name: supplier_name || 'Okänd leverantör',
    invoice_number,
    amount,
    vat_amount,
    currency: 'SEK',
    invoice_date,
    due_date,
    ocr_number,
    payment_account,
  };
}
