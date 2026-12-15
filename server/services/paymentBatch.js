import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { config } from '../config.js';
import { resolveGmailSyncMode } from './gmailSync.js';
import { sendViaSmtp } from './imapSync.js';

const execFileAsync = promisify(execFile);

const A4_WIDTH = 595.28;
const A4_HEIGHT = 841.89;

/**
 * WinAnsi-safe sanitizer for StandardFonts (Helvetica / HelveticaBold) in pdf-lib.
 * Preserves Swedish å, ä, ö, Å, Ä, Ö, é, etc., and replaces unsupported Unicode symbols.
 */
function toWinAnsiSafe(input) {
  return String(input ?? '')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u00a0/g, ' ')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function wrapText(text, font, fontSize, maxWidth) {
  const clean = toWinAnsiSafe(text);
  if (!clean) return [''];
  const words = clean.split(' ');
  const lines = [];
  let current = '';

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, fontSize) <= maxWidth) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      // Hard-split single very long tokens
      if (font.widthOfTextAtSize(word, fontSize) > maxWidth) {
        let chunk = '';
        for (const ch of word) {
          if (font.widthOfTextAtSize(chunk + ch, fontSize) > maxWidth && chunk) {
            lines.push(chunk);
            chunk = ch;
          } else {
            chunk += ch;
          }
        }
        current = chunk;
      } else {
        current = word;
      }
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [''];
}

function formatSvDateTime(iso) {
  if (!iso) return '-';
  try {
    return new Intl.DateTimeFormat('sv-SE', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return String(iso).slice(0, 16);
  }
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function decodeHtmlEntities(str) {
  return String(str ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/**
 * Builds a single combined PDF:
 *  - Page 1 (and overflow summary pages if many invoices): Sammanställning
 *  - Following pages: Every selected invoice's PDF/image attachment in exact order
 */
export async function buildCombinedPaymentPdf(invoices, { recipientEmail, actor, note = '' }) {
  const merged = await PDFDocument.create();
  const fontRegular = await merged.embedFont(StandardFonts.Helvetica);
  const fontBold = await merged.embedFont(StandardFonts.HelveticaBold);

  // Step 1: Load attachments into a temporary holding PDF so we know exact page counts before drawing Page 1
  const attachmentsDoc = await PDFDocument.create();
  const attFontReg = await attachmentsDoc.embedFont(StandardFonts.Helvetica);
  const attFontBold = await attachmentsDoc.embedFont(StandardFonts.HelveticaBold);

  const itemMeta = [];
  for (let i = 0; i < invoices.length; i++) {
    const inv = invoices[i];
    const startOffset = attachmentsDoc.getPageCount();
    let attachedCount = 0;

    const attList =
      Array.isArray(inv.attachments) && inv.attachments.length > 0
        ? inv.attachments
        : inv.attachment_path
        ? [
            {
              storage_path: inv.attachment_path,
              filename: inv.attachment_filename || inv.attachment_path,
              mime_type: inv.attachment_mime || '',
            },
          ]
        : [];

    for (const att of attList) {
      if (!att?.storage_path) continue;
      const fullPath = path.join(config.uploadDir, path.basename(att.storage_path));
      try {
        const bytes = await fs.readFile(fullPath);
        const mime = (att.mime_type || '').toLowerCase();
        const lowerName = (att.filename || att.storage_path || '').toLowerCase();

        if (mime.includes('pdf') || lowerName.endsWith('.pdf')) {
          const srcPdf = await PDFDocument.load(bytes, { ignoreEncryption: true });
          const copied = await attachmentsDoc.copyPages(srcPdf, srcPdf.getPageIndices());
          for (const page of copied) {
            attachmentsDoc.addPage(page);
            attachedCount++;
          }
        } else if (
          mime.includes('png') ||
          lowerName.endsWith('.png') ||
          mime.includes('jpeg') ||
          mime.includes('jpg') ||
          /\.jpe?g$/.test(lowerName)
        ) {
          const img =
            mime.includes('png') || lowerName.endsWith('.png')
              ? await attachmentsDoc.embedPng(bytes)
              : await attachmentsDoc.embedJpg(bytes);
          const page = attachmentsDoc.addPage([A4_WIDTH, A4_HEIGHT]);
          const margin = 36;
          const maxW = A4_WIDTH - margin * 2;
          const maxH = A4_HEIGHT - margin * 2;
          const scale = Math.min(maxW / img.width, maxH / img.height, 1);
          const w = img.width * scale;
          const h = img.height * scale;
          page.drawImage(img, {
            x: (A4_WIDTH - w) / 2,
            y: A4_HEIGHT - margin - h,
            width: w,
            height: h,
          });
          attachedCount++;
        }
      } catch (err) {
        console.warn(`[paymentBatch] Kunde inte bifoga fil "${att.filename}" för ${inv.id}:`, err.message);
      }
    }

    // Fallback slip page if invoice had no PDF/image attachment or couldn't be read
    if (attachedCount === 0) {
      const slip = attachmentsDoc.addPage([A4_WIDTH, A4_HEIGHT]);
      slip.drawText(toWinAnsiSafe(`Fakturabilaga #${i + 1} (utan PDF-fil)`), {
        x: 48,
        y: A4_HEIGHT - 72,
        size: 16,
        font: attFontBold,
        color: rgb(0.118, 0.227, 0.373),
      });
      const details = [
        `Avsändare / Leverantör: ${inv.supplier_name || '-'}`,
        `Ämne: ${inv.email_subject || inv.description || '-'}`,
        `Konto / kostnadsställe: ${inv.account_code || '-'}`,
        `Attesterad av: ${inv.approved_by_name || '-'} (${formatSvDateTime(inv.approved_at)})`,
        `Kommentar: ${inv.approval_comment || '-'}`,
      ];
      let y = A4_HEIGHT - 110;
      for (const line of details) {
        for (const wrapped of wrapText(line, attFontReg, 11, A4_WIDTH - 96)) {
          slip.drawText(wrapped, { x: 48, y, size: 11, font: attFontReg, color: rgb(0.15, 0.18, 0.22) });
          y -= 18;
        }
      }
      if (inv.email_snippet) {
        y -= 12;
        slip.drawText('Mejlutdrag:', { x: 48, y, size: 11, font: attFontBold, color: rgb(0.15, 0.18, 0.22) });
        y -= 18;
        for (const wrapped of wrapText(decodeHtmlEntities(inv.email_snippet), attFontReg, 10, A4_WIDTH - 96)) {
          slip.drawText(wrapped, { x: 48, y, size: 10, font: attFontReg, color: rgb(0.35, 0.4, 0.46) });
          y -= 15;
        }
      }
      attachedCount = 1;
    }

    itemMeta.push({
      index: i + 1,
      invoice: inv,
      relStart: startOffset,
      pageCount: attachedCount,
    });
  }

  // Step 2: Estimate summary page count (1 page for up to ~12 invoices; dynamically adds pages if needed)
  const colX = { nr: 46, subject: 74, account: 300, approver: 405, page: 512 };
  const colW = { subject: 218, account: 98, approver: 100 };

  // Pre-layout rows to know exact summary pages before printing page numbers
  const preparedRows = itemMeta.map((item) => {
    const inv = item.invoice;
    const titleText = inv.email_subject || inv.description || inv.supplier_name || 'Faktura';
    const senderLine = inv.supplier_name && titleText !== inv.supplier_name ? inv.supplier_name : '';
    const subjectLines = wrapText(titleText, fontBold, 9.5, colW.subject);
    const senderLines = senderLine ? wrapText(senderLine, fontRegular, 8.5, colW.subject) : [];
    const commentLines = inv.approval_comment
      ? wrapText(`Kommentar: ${inv.approval_comment}`, fontRegular, 8.2, colW.subject + colW.account)
      : [];
    const accountLines = wrapText(inv.account_code || '-', fontRegular, 8.5, colW.account);
    const approverLines = [
      ...wrapText(inv.approved_by_name || '-', fontBold, 8.5, colW.approver),
      ...(inv.approved_at ? [toWinAnsiSafe(formatSvDateTime(inv.approved_at))] : []),
    ];

    const leftHeight = subjectLines.length * 12 + senderLines.length * 11;
    const rightHeight = Math.max(accountLines.length * 11, approverLines.length * 11);
    const mainHeight = Math.max(leftHeight, rightHeight, 20);
    const commentHeight = commentLines.length ? commentLines.length * 10.5 + 4 : 0;
    const rowHeight = mainHeight + commentHeight + 12;

    return {
      item,
      subjectLines,
      senderLines,
      commentLines,
      accountLines,
      approverLines,
      mainHeight,
      rowHeight,
    };
  });

  // Paginate summary rows
  const summaryPagesRows = [];
  let curRows = [];
  const firstPageStartY = A4_HEIGHT - 224 - (note ? 28 : 0);
  const nextPageStartY = A4_HEIGHT - 96;
  const minY = 66;
  let yCursor = firstPageStartY;

  for (const row of preparedRows) {
    if (yCursor - row.rowHeight < minY && curRows.length > 0) {
      summaryPagesRows.push(curRows);
      curRows = [];
      yCursor = nextPageStartY;
    }
    curRows.push(row);
    yCursor -= row.rowHeight;
  }
  summaryPagesRows.push(curRows);

  const summaryPageCount = summaryPagesRows.length;
  const sentAtIso = new Date().toISOString();

  // Compute absolute page ranges for each invoice
  const itemSummaries = itemMeta.map((m) => {
    const startPage = summaryPageCount + m.relStart + 1;
    const endPage = startPage + m.pageCount - 1;
    const pageLabel = startPage === endPage ? `Sida ${startPage}` : `Sida ${startPage}-${endPage}`;
    return {
      nr: m.index,
      id: m.invoice.id,
      supplier: m.invoice.supplier_name || '-',
      subject: m.invoice.email_subject || m.invoice.description || m.invoice.supplier_name || 'Faktura',
      accountCode: m.invoice.account_code || '-',
      approvedBy: m.invoice.approved_by_name || '-',
      approvedAt: formatSvDateTime(m.invoice.approved_at),
      comment: m.invoice.approval_comment || '',
      pageLabel,
      startPage,
      endPage,
    };
  });

  // Step 3: Draw summary cover page(s) onto merged PDF
  for (let pIdx = 0; pIdx < summaryPagesRows.length; pIdx++) {
    const page = merged.addPage([A4_WIDTH, A4_HEIGHT]);
    const isFirst = pIdx === 0;

    if (isFirst) {
      // Navy header band + gold accent bar
      page.drawRectangle({
        x: 0,
        y: A4_HEIGHT - 88,
        width: A4_WIDTH,
        height: 88,
        color: rgb(0.118, 0.227, 0.373),
      });
      page.drawRectangle({
        x: 0,
        y: A4_HEIGHT - 91,
        width: A4_WIDTH,
        height: 3,
        color: rgb(0.706, 0.541, 0.243),
      });

      page.drawText(toWinAnsiSafe(config.organizationName), {
        x: 44,
        y: A4_HEIGHT - 42,
        size: 20,
        font: fontBold,
        color: rgb(1, 1, 1),
      });
      page.drawText(toWinAnsiSafe('Sammanställning – Attesterade leverantörsfakturor för betalning'), {
        x: 44,
        y: A4_HEIGHT - 64,
        size: 11,
        font: fontRegular,
        color: rgb(0.88, 0.91, 0.96),
      });

      // Metadata info box
      const metaBoxH = note ? 92 : 66;
      const metaBoxY = A4_HEIGHT - 112 - metaBoxH;
      page.drawRectangle({
        x: 44,
        y: metaBoxY,
        width: A4_WIDTH - 88,
        height: metaBoxH,
        color: rgb(0.972, 0.965, 0.949),
        borderColor: rgb(0.88, 0.86, 0.82),
        borderWidth: 1,
      });

      const metaTopY = metaBoxY + metaBoxH - 22;
      page.drawText(toWinAnsiSafe(`Skickad: ${formatSvDateTime(sentAtIso)}`), {
        x: 56,
        y: metaTopY,
        size: 9.5,
        font: fontBold,
        color: rgb(0.12, 0.16, 0.22),
      });
      page.drawText(toWinAnsiSafe(`Skickad av: ${actor?.name || 'Administratör'}`), {
        x: 56,
        y: metaTopY - 17,
        size: 9.5,
        font: fontRegular,
        color: rgb(0.25, 0.3, 0.36),
      });
      page.drawText(toWinAnsiSafe(`Antal fakturor: ${invoices.length} st`), {
        x: 320,
        y: metaTopY,
        size: 9.5,
        font: fontBold,
        color: rgb(0.118, 0.227, 0.373),
      });
      page.drawText(toWinAnsiSafe(`Mottagare: ${recipientEmail}`), {
        x: 320,
        y: metaTopY - 17,
        size: 9.5,
        font: fontRegular,
        color: rgb(0.25, 0.3, 0.36),
      });
      if (note) {
        page.drawText(toWinAnsiSafe(`Meddelande: ${note.slice(0, 95)}`), {
          x: 56,
          y: metaTopY - 40,
          size: 9,
          font: fontRegular,
          color: rgb(0.25, 0.3, 0.36),
        });
      }
    } else {
      page.drawText(toWinAnsiSafe(`${config.organizationName} – Sammanställning (forts.)`), {
        x: 44,
        y: A4_HEIGHT - 44,
        size: 13,
        font: fontBold,
        color: rgb(0.118, 0.227, 0.373),
      });
    }

    // Table header bar
    const headerY = isFirst ? A4_HEIGHT - 202 - (note ? 28 : 0) : A4_HEIGHT - 74;
    page.drawRectangle({
      x: 44,
      y: headerY - 6,
      width: A4_WIDTH - 88,
      height: 22,
      color: rgb(0.92, 0.94, 0.97),
    });

    const hdrOpts = { size: 8.5, font: fontBold, color: rgb(0.118, 0.227, 0.373) };
    page.drawText('NR', { x: colX.nr, y: headerY + 1, ...hdrOpts });
    page.drawText('FAKTURA / AVSÄNDARE', { x: colX.subject, y: headerY + 1, ...hdrOpts });
    page.drawText('KONTO', { x: colX.account, y: headerY + 1, ...hdrOpts });
    page.drawText('ATTESTERAD AV', { x: colX.approver, y: headerY + 1, ...hdrOpts });
    page.drawText('SIDA', { x: colX.page, y: headerY + 1, ...hdrOpts });

    let y = headerY - 22;
    const rowsForPage = summaryPagesRows[pIdx];
    for (let rIdx = 0; rIdx < rowsForPage.length; rIdx++) {
      const row = rowsForPage[rIdx];
      const summary = itemSummaries[row.item.index - 1];

      // Subtle alternating zebra background
      if (rIdx % 2 === 1) {
        page.drawRectangle({
          x: 44,
          y: y - row.rowHeight + 14,
          width: A4_WIDTH - 88,
          height: row.rowHeight,
          color: rgb(0.985, 0.985, 0.98),
        });
      }

      page.drawText(String(summary.nr), {
        x: colX.nr,
        y,
        size: 9.5,
        font: fontBold,
        color: rgb(0.118, 0.227, 0.373),
      });

      let sy = y;
      for (const l of row.subjectLines) {
        page.drawText(l, { x: colX.subject, y: sy, size: 9.5, font: fontBold, color: rgb(0.12, 0.16, 0.22) });
        sy -= 12;
      }
      for (const l of row.senderLines) {
        page.drawText(l, { x: colX.subject, y: sy, size: 8.5, font: fontRegular, color: rgb(0.38, 0.43, 0.5) });
        sy -= 11;
      }

      let ay = y;
      for (const l of row.accountLines) {
        page.drawText(l, { x: colX.account, y: ay, size: 8.5, font: fontRegular, color: rgb(0.2, 0.25, 0.32) });
        ay -= 11;
      }

      let py = y;
      for (let ai = 0; ai < row.approverLines.length; ai++) {
        page.drawText(row.approverLines[ai], {
          x: colX.approver,
          y: py,
          size: ai === 0 ? 8.5 : 8,
          font: ai === 0 ? fontBold : fontRegular,
          color: ai === 0 ? rgb(0.08, 0.42, 0.26) : rgb(0.4, 0.45, 0.52),
        });
        py -= 11;
      }

      page.drawText(toWinAnsiSafe(summary.pageLabel), {
        x: colX.page,
        y,
        size: 8.5,
        font: fontBold,
        color: rgb(0.118, 0.227, 0.373),
      });

      if (row.commentLines.length) {
        let cy = y - row.mainHeight - 2;
        for (const l of row.commentLines) {
          page.drawText(l, { x: colX.subject, y: cy, size: 8.2, font: fontRegular, color: rgb(0.35, 0.4, 0.46) });
          cy -= 10.5;
        }
      }

      // Row divider
      const lineY = y - row.rowHeight + 14;
      page.drawLine({
        start: { x: 44, y: lineY },
        end: { x: A4_WIDTH - 44, y: lineY },
        thickness: 0.6,
        color: rgb(0.88, 0.89, 0.91),
      });

      y -= row.rowHeight;
    }

    // Footer
    const totalPages = summaryPageCount + attachmentsDoc.getPageCount();
    page.drawText(
      toWinAnsiSafe(`Samtliga fakturaunderlag följer i denna PDF. Sida ${pIdx + 1} av ${totalPages}.`),
      {
        x: 44,
        y: 34,
        size: 8.5,
        font: fontRegular,
        color: rgb(0.45, 0.49, 0.55),
      }
    );
  }

  // Step 4: Append all invoice attachment pages right after the summary cover page(s)
  const copiedAll = await merged.copyPages(attachmentsDoc, attachmentsDoc.getPageIndices());
  for (const p of copiedAll) {
    merged.addPage(p);
  }

  const pdfBytes = await merged.save();
  const datePart = sentAtIso.slice(0, 10);
  const shortId = crypto.randomBytes(3).toString('hex');
  const filename = `betalningsunderlag-${datePart}-${shortId}.pdf`;
  const filePath = path.join(config.uploadDir, filename);

  return {
    pdfBytes,
    filename,
    filePath,
    sentAtIso,
    pageCount: merged.getPageCount(),
    itemSummaries,
  };
}

export function buildPaymentEmailHtml({ itemSummaries, recipientEmail, actor, note = '', pdfFilename, sentAtIso }) {
  const rowsHtml = itemSummaries
    .map(
      (s, i) => `
      <tr style="background-color:${i % 2 === 1 ? '#f9fafb' : '#ffffff'};">
        <td style="padding:9px 10px;border-bottom:1px solid #e5e7eb;font-weight:600;color:#1e3a5f;vertical-align:top;">${s.nr}</td>
        <td style="padding:9px 10px;border-bottom:1px solid #e5e7eb;vertical-align:top;">
          <div style="font-weight:600;color:#111827;">${escapeHtml(s.subject)}</div>
          ${s.supplier && s.supplier !== s.subject ? `<div style="font-size:12px;color:#6b7280;margin-top:2px;">${escapeHtml(s.supplier)}</div>` : ''}
          ${s.comment ? `<div style="font-size:12px;color:#4b5563;margin-top:3px;"><em>Kommentar: ${escapeHtml(s.comment)}</em></div>` : ''}
        </td>
        <td style="padding:9px 10px;border-bottom:1px solid #e5e7eb;color:#374151;vertical-align:top;">${escapeHtml(s.accountCode)}</td>
        <td style="padding:9px 10px;border-bottom:1px solid #e5e7eb;vertical-align:top;">
          <div style="font-weight:600;color:#146c43;">${escapeHtml(s.approvedBy)}</div>
          <div style="font-size:12px;color:#6b7280;">${escapeHtml(s.approvedAt)}</div>
        </td>
        <td style="padding:9px 10px;border-bottom:1px solid #e5e7eb;font-weight:600;color:#1e3a5f;white-space:nowrap;vertical-align:top;">${escapeHtml(s.pageLabel)}</td>
      </tr>`
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="sv">
<body style="margin:0;padding:20px;background-color:#f6f4ef;font-family:Arial,Helvetica,sans-serif;color:#1c2430;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:720px;margin:0 auto;background:#ffffff;border:1px solid #e5e1d8;border-radius:10px;overflow:hidden;">
    <tr>
      <td style="background:#1e3a5f;padding:20px 24px;border-bottom:3px solid #b48a3e;color:#ffffff;">
        <div style="font-size:20px;font-weight:700;">${escapeHtml(config.organizationName)}</div>
        <div style="font-size:13px;color:#dbe4f0;margin-top:4px;">Attesterade leverantörsfakturor för betalning</div>
      </td>
    </tr>
    <tr>
      <td style="padding:20px 24px;">
        <p style="margin:0 0 12px;font-size:14px;line-height:1.5;">
          Hej!<br/>
          Bifogat i en samlad PDF-fil (<strong>${escapeHtml(pdfFilename)}</strong>) finns <strong>${itemSummaries.length} st</strong> attesterade leverantörsfakturor för betalning. Sammanställningen finns även på sida 1 i PDF-filen.
        </p>
        ${note ? `<p style="margin:0 0 14px;padding:10px 12px;background:#faf9f6;border-left:3px solid #b48a3e;font-size:13.5px;">${escapeHtml(note)}</p>` : ''}
        <table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;font-size:13px;border:1px solid #e5e7eb;">
          <thead>
            <tr style="background:#edf2f7;color:#1e3a5f;text-align:left;">
              <th style="padding:9px 10px;border-bottom:1px solid #cbd5e1;">Nr</th>
              <th style="padding:9px 10px;border-bottom:1px solid #cbd5e1;">Faktura / Avsändare</th>
              <th style="padding:9px 10px;border-bottom:1px solid #cbd5e1;">Konto</th>
              <th style="padding:9px 10px;border-bottom:1px solid #cbd5e1;">Attesterad av</th>
              <th style="padding:9px 10px;border-bottom:1px solid #cbd5e1;">Sida i PDF</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml}
          </tbody>
        </table>
        <p style="margin:16px 0 0;font-size:12px;color:#6b7280;">
          Skickad ${escapeHtml(formatSvDateTime(sentAtIso))} av ${escapeHtml(actor?.name || 'Administratör')} till ${escapeHtml(recipientEmail)} via St Peters Församlings leverantörsfakturasystem.
        </p>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function runGmailSendCli(args) {
  const env = { ...process.env };
  if (config.gmailAccount) env.AGY_ACCOUNT = config.gmailAccount;
  const safeArgs =
    process.platform === 'win32'
      ? args.map((a) => (/\s/.test(a) ? `"${a}"` : a))
      : args;
  return execFileAsync('gmail', safeArgs, {
    shell: process.platform === 'win32',
    maxBuffer: 25 * 1024 * 1024,
    env,
  });
}

async function sendViaGmailCloudApi({ to, subject, htmlBody, pdfBytes, pdfFilename }) {
  const { clientId, clientSecret, refreshToken } = config.gmailOAuth;
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  if (!tokenRes.ok) {
    throw new Error(`Kunde inte förnya Gmail OAuth-token (${tokenRes.status}).`);
  }
  const { access_token } = await tokenRes.json();

  const boundary = `st-peters-${crypto.randomBytes(8).toString('hex')}`;
  const encodedSubject = `=?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`;
  const mime = [
    `To: ${to}`,
    `Subject: ${encodedSubject}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(htmlBody, 'utf8').toString('base64'),
    '',
    `--${boundary}`,
    `Content-Type: application/pdf; name="${pdfFilename}"`,
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: attachment; filename="${pdfFilename}"`,
    '',
    Buffer.from(pdfBytes).toString('base64'),
    '',
    `--${boundary}--`,
  ].join('\r\n');

  const raw = Buffer.from(mime, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

  const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${access_token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ raw }),
  });

  if (!res.ok) {
    throw new Error(`Kunde inte skicka mejl via Gmail API (${res.status}): ${await res.text()}`);
  }
  return res.json();
}

export async function sendPaymentBatchEmail({ to, subject, htmlBody, pdfBytes, pdfPath, pdfFilename }) {
  const mode = await resolveGmailSyncMode();
  if (mode === 'unconfigured') {
    throw new Error('Ingen Gmail-anslutning är konfigurerad för att skicka mejl.');
  }

  if (mode === 'imap-smtp') {
    return sendViaSmtp({ to, subject, htmlBody, pdfBytes, pdfFilename });
  }

  if (mode === 'gmail-api') {
    return sendViaGmailCloudApi({ to, subject, htmlBody, pdfBytes, pdfFilename });
  }

  // gmail-cli mode
  const tempHtmlPath = path.join(config.uploadDir, `tmp-mail-${crypto.randomBytes(4).toString('hex')}.html`);
  await fs.writeFile(tempHtmlPath, htmlBody, 'utf8');
  try {
    // Keep subject free of cmd.exe metacharacters on Windows
    const safeSubject = subject.replace(/["%&|<>]/g, '');
    await runGmailSendCli([
      'mutate',
      'send-with-attachment',
      '--to',
      to,
      '--subject',
      safeSubject,
      '--body-file',
      tempHtmlPath,
      '--html',
      '--file',
      pdfPath,
    ]);
  } finally {
    await fs.unlink(tempHtmlPath).catch(() => {});
  }
}
