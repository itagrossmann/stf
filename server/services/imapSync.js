import fs from 'node:fs/promises';
import path from 'node:path';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';
import { config } from '../config.js';
import { computeFileHash } from './fileHash.js';
import { extractInvoiceMetadata, extractPdfText } from './invoiceParser.js';

function sanitizeFilename(name) {
  return String(name || 'bilaga').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}

function isIgnoredNonDocument(filename = '', mime = '') {
  const lower = filename.toLowerCase();
  const m = mime.toLowerCase();
  if (/\.(p7s|p7m|vcf|ics|asc|sig)$/i.test(lower)) return true;
  if (m.includes('pkcs7') || m === 'text/calendar' || m === 'text/vcard') return true;
  return false;
}

function collectRelevantAttachments(attachments = []) {
  const kept = attachments.filter((a) => {
    if (!a || !a.content) return false;
    const filename = a.filename || '';
    const mime = (a.contentType || 'application/octet-stream').toLowerCase();
    if (isIgnoredNonDocument(filename, mime)) return false;
    // Skip tiny inline signature icons/logos (< 15 KB inline images with cid)
    const size = a.size || a.content?.length || 0;
    const isInlineImg =
      mime.startsWith('image/') &&
      (a.contentDisposition === 'inline' || Boolean(a.cid)) &&
      size < 15 * 1024;
    if (isInlineImg) return false;
    // Require a filename or PDF/image mime
    return Boolean(filename || mime.includes('pdf') || mime.startsWith('image/'));
  });

  // Sort PDFs first, then images, then other files (preserving original order within each group)
  const priority = (a) => {
    const mime = (a.contentType || '').toLowerCase();
    const name = (a.filename || '').toLowerCase();
    if (mime.includes('pdf') || name.endsWith('.pdf')) return 0;
    if (mime.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(name)) return 1;
    return 2;
  };
  return kept
    .map((a, idx) => ({ a, idx, p: priority(a) }))
    .sort((x, y) => x.p - y.p || x.idx - y.idx)
    .map((x) => x.a);
}

function createImapClient() {
  return new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: {
      user: config.gmailInboxEmail,
      pass: config.gmailAppPassword,
    },
    logger: false,
  });
}

function formatImapError(err, step = '') {
  const details = [err?.responseText, typeof err?.response === 'string' ? err.response : '', err?.serverResponseCode]
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .join(' | ');

  if (err?.authenticationFailed || /AUTHENTICATIONFAILED|Invalid credentials|Application-specific password/i.test(details)) {
    return new Error(
      `Gmail IMAP-inloggning misslyckades för ${config.gmailInboxEmail}. Kontrollera att GMAIL_APP_PASSWORD i Render är ett giltigt 16-teckens Google App-lösenord (inte det vanliga Gmail-lösenordet) och att IMAP är aktiverat i Gmail.${details ? ` (Gmail svarade: ${details})` : ''}`
    );
  }

  const base = err?.message || 'Okänt IMAP-fel';
  const stepLabel = step ? ` [${step}]` : '';
  return new Error(details ? `IMAP-fel${stepLabel}: ${base} (${details})` : `IMAP-fel${stepLabel}: ${base}`);
}

async function resolveOrCreateMailbox(client, labelName) {
  if (!labelName) return null;
  try {
    const boxes = await client.list();
    const existing = boxes.find(
      (b) =>
        b.path?.toLowerCase() === labelName.toLowerCase() ||
        b.name?.toLowerCase() === labelName.toLowerCase()
    );
    if (existing?.path) return existing.path;
  } catch (err) {
    console.warn(`[imapSync] Kunde inte lista mappar:`, err.message);
  }
  try {
    await client.mailboxCreate(labelName);
    return labelName;
  } catch (err) {
    console.warn(`[imapSync] Kunde inte skapa mapp "${labelName}":`, err.responseText || err.message);
    return labelName;
  }
}

/**
 * Syncs unhandled emails from Gmail INBOX via IMAP using a Google App Password.
 * Enforces the exact same rules as Gmail API / CLI:
 * - Only processes unhandled emails (in INBOX with NO user labels)
 * - Valid new invoices -> imported + moved to "Mail Synkad"
 * - Non-invoice emails & duplicates -> NOT imported + moved to "Mail Ej Synkad"
 */
export async function syncViaImap(store, { includeAllInbox = false, max = 30, forceMessageIds = [] } = {}) {
  await fs.mkdir(config.uploadDir, { recursive: true });
  const forceIds = Array.isArray(forceMessageIds) ? forceMessageIds.filter(Boolean) : [];
  const forceSet = new Set(forceIds);

  const client = createImapClient();
  let currentStep = 'connect';
  try {
    await client.connect();
  } catch (err) {
    throw formatImapError(err, 'inloggning');
  }

  const imported = [];
  const duplicates = [];
  let checkedCount = 0;
  let movedCount = 0;
  let movedExcludedCount = 0;
  let skippedExisting = 0;
  let skippedExcluded = 0;
  let skippedNonInvoice = 0;
  let targetLabelName = config.gmailProcessedLabel;
  let excludedLabelName = config.gmailExcludedLabel;

  try {
    currentStep = 'labels';
    targetLabelName = (await resolveOrCreateMailbox(client, config.gmailProcessedLabel)) || config.gmailProcessedLabel;
    excludedLabelName = (await resolveOrCreateMailbox(client, config.gmailExcludedLabel)) || config.gmailExcludedLabel;

    const sourceMailbox = forceIds.length > 0 ? excludedLabelName : 'INBOX';
    currentStep = `open:${sourceMailbox}`;
    const lock = await client.getMailboxLock(sourceMailbox);

    try {
      currentStep = 'search';
      const rawUids = await client.search({ all: true }, { uid: true });
      const uids = Array.isArray(rawUids) ? rawUids : [];
      const recentUids = forceIds.length > 0 ? uids : uids.slice(-max).reverse();

      const movesToSynced = [];
      const movesToExcluded = [];

      for (const uid of recentUids) {
        currentStep = `fetch:${uid}`;
        const msg = await client.fetchOne(
          uid,
          { uid: true, source: true, labels: true, emailId: true, internalDate: true },
          { uid: true }
        );
        if (!msg || !msg.source) continue;

        const msgId = msg.emailId ? `gm-${msg.emailId}` : `imap-uid-${uid}`;

        if (forceIds.length > 0 && !forceSet.has(msgId)) {
          continue;
        }

        checkedCount++;

        // Skip any message that already has a user Gmail label (unless force-imported)
        const labelList = Array.from(msg.labels || []);
        const hasUserLabel = labelList.some((lbl) => !String(lbl).startsWith('\\'));
        if (!forceSet.has(msgId) && hasUserLabel) {
          skippedExcluded++;
          continue;
        }

        const existing = await store.findInvoiceByGmailId(msgId);
        if (existing) {
          skippedExisting++;
          if (sourceMailbox === 'INBOX') movesToSynced.push(uid);
          continue;
        }

        const parsed = await simpleParser(msg.source);
        const from = parsed.from?.text || '';
        const subject = parsed.subject || '(Inget ämne)';
        const rawDate = msg.internalDate || parsed.date || Date.now();
        const dateObj = rawDate instanceof Date ? rawDate : new Date(rawDate);
        const receivedAt = Number.isNaN(dateObj.getTime()) ? new Date().toISOString() : dateObj.toISOString();
        const plainText = parsed.text || '';

        const relevantAttachments = collectRelevantAttachments(parsed.attachments || []);
        const hasInvoiceAttachment = relevantAttachments.some((a) => {
          const attName = a.filename || '';
          const attMime = (a.contentType || '').toLowerCase();
          return (
            attMime.includes('pdf') ||
            attMime.startsWith('image/') ||
            /\.(pdf|png|jpe?g|webp)$/i.test(attName)
          );
        });
        const hasInvoiceKeyword = /faktura|invoice|betalning|avi\b|kvitto|p[åa]minnelse/i.test(
          `${subject}\n${plainText}`
        );
        const isGoogleSystem = /accounts\.google\.com|no-reply@google\.com/i.test(from);

        if (
          !includeAllInbox &&
          !forceSet.has(msgId) &&
          (isGoogleSystem || (!hasInvoiceAttachment && !hasInvoiceKeyword))
        ) {
          skippedNonInvoice++;
          movesToExcluded.push(uid);
          continue;
        }

        const savedAttachments = [];
        const savedFullPaths = [];
        const pdfTexts = [];

        for (let attIdx = 0; attIdx < relevantAttachments.length; attIdx++) {
          const att = relevantAttachments[attIdx];
          const attMime = (att.contentType || 'application/octet-stream').toLowerCase();
          const defaultExt = attMime.includes('pdf')
            ? '.pdf'
            : attMime.includes('png')
            ? '.png'
            : attMime.includes('jpeg') || attMime.includes('jpg')
            ? '.jpg'
            : '';
          const attName = att.filename || `bilaga-${attIdx + 1}${defaultExt}`;
          const safeName = `${msgId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12)}-${attIdx + 1}-${sanitizeFilename(attName)}`;
          const fullPath = path.join(config.uploadDir, safeName);
          await fs.writeFile(fullPath, att.content);
          savedFullPaths.push(fullPath);

          const hash = await computeFileHash(fullPath);
          if (attMime.includes('pdf') || attName.toLowerCase().endsWith('.pdf')) {
            const textChunk = await extractPdfText(fullPath);
            if (textChunk) pdfTexts.push(textChunk);
          }

          savedAttachments.push({
            filename: attName,
            storage_path: safeName,
            mime_type: attMime,
            file_hash: hash,
          });
        }

        const primaryAtt = savedAttachments[0] || null;
        const pdfText = pdfTexts.join('\n\n');

        const meta = extractInvoiceMetadata({
          text: `${pdfText}\n${plainText}`,
          subject,
          from,
          filename: primaryAtt?.filename || '',
        });

        const dup = await store.findPotentialDuplicate({
          file_hash: primaryAtt?.file_hash || null,
          file_hashes: savedAttachments.map((a) => a.file_hash).filter(Boolean),
          ocr_number: meta.ocr_number,
          invoice_number: meta.invoice_number,
          payment_account: meta.payment_account,
          supplier_name: meta.supplier_name,
          attachment_filename: primaryAtt?.filename || null,
          amount: meta.amount,
        });

        if (dup && !forceSet.has(msgId)) {
          for (const fp of savedFullPaths) {
            await fs.unlink(fp).catch(() => {});
          }
          movesToExcluded.push(uid);
          duplicates.push({
            gmailMessageId: msgId,
            subject,
            sender: from,
            receivedAt,
            attachmentFilename: primaryAtt?.filename || null,
            reason: dup.reason,
            existingId: dup.match.id,
            existingSubject: dup.match.email_subject || dup.match.description || dup.match.supplier_name,
            existingSupplier: dup.match.supplier_name,
            existingStatus: dup.match.status,
            existingCreatedAt: dup.match.email_received_at || dup.match.created_at,
          });
          continue;
        }

        const attNote =
          savedAttachments.length > 1
            ? `Importerad från ${config.gmailInboxEmail} med ${savedAttachments.length} bilagor: ${savedAttachments.map((a) => `"${a.filename}"`).join(', ')}.`
            : primaryAtt
            ? `Importerad från ${config.gmailInboxEmail} med bilaga "${primaryAtt.filename}".`
            : `Importerad från ${config.gmailInboxEmail} (utan bilaga).`;

        const created = await store.createInvoice(
          {
            gmail_message_id: msgId,
            source: 'gmail',
            sender_email: from,
            email_subject: subject,
            email_received_at: receivedAt,
            email_snippet: plainText.replace(/\s+/g, ' ').trim().slice(0, 260),
            supplier_name: meta.supplier_name,
            invoice_number: meta.invoice_number,
            invoice_date: meta.invoice_date || receivedAt.slice(0, 10),
            due_date: meta.due_date,
            amount: meta.amount,
            vat_amount: meta.vat_amount,
            currency: meta.currency,
            ocr_number: meta.ocr_number,
            payment_account: meta.payment_account,
            description: subject,
            attachment_filename: primaryAtt?.filename || null,
            attachment_path: primaryAtt?.storage_path || null,
            attachment_mime: primaryAtt?.mime_type || null,
            file_hash: primaryAtt?.file_hash || null,
            attachments: savedAttachments,
            duplicate_of_id: dup ? dup.match.id : null,
            duplicate_reason: dup ? dup.reason : null,
            status: 'inkommen',
            is_demo: 0,
          },
          {
            id: 'system',
            name: `Gmail-synk (${config.gmailInboxEmail})`,
            role: 'system',
          },
          dup ? `Importerad trots dubblettvarning: ${dup.reason}` : attNote
        );

        movesToSynced.push(uid);
        imported.push(created);
      }

      // Move processed messages cleanly out of source mailbox to target Gmail labels
      if (movesToSynced.length > 0 && targetLabelName) {
        currentStep = `move:${targetLabelName}`;
        await client.messageMove(movesToSynced, targetLabelName, { uid: true });
        movedCount += movesToSynced.length;
      }
      if (movesToExcluded.length > 0 && excludedLabelName && sourceMailbox === 'INBOX') {
        currentStep = `move:${excludedLabelName}`;
        await client.messageMove(movesToExcluded, excludedLabelName, { uid: true });
        movedExcludedCount += movesToExcluded.length;
      }
    } finally {
      lock.release();
    }
  } catch (err) {
    throw formatImapError(err, currentStep);
  } finally {
    await client.logout().catch(() => {});
  }

  const syncedAt = new Date().toISOString();
  const summary = {
    mode: 'imap-smtp',
    inboxEmail: config.gmailInboxEmail,
    processedLabel: targetLabelName,
    excludedLabel: excludedLabelName,
    checkedCount,
    importedCount: imported.length,
    movedCount,
    movedExcludedCount,
    duplicateCount: duplicates.length,
    skippedExisting,
    skippedExcluded,
    skippedNonInvoice,
    syncedAt,
  };

  await store.setSetting('last_gmail_sync_at', syncedAt);
  await store.setSetting('last_gmail_sync_summary', JSON.stringify(summary));

  return { ...summary, imported, duplicates };
}

/**
 * Sends a payment batch email with HTML summary + combined PDF attachment via Gmail SMTP
 * using a Google App Password (no OAuth setup or 7-day token expiry).
 */
export async function sendViaSmtp({ to, subject, htmlBody, pdfBytes, pdfFilename }) {
  const transporter = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: {
      user: config.gmailInboxEmail,
      pass: config.gmailAppPassword,
    },
  });

  return transporter.sendMail({
    from: `"${config.organizationName}" <${config.gmailInboxEmail}>`,
    to,
    subject,
    html: htmlBody,
    attachments: [
      {
        filename: pdfFilename,
        content: Buffer.from(pdfBytes),
        contentType: 'application/pdf',
      },
    ],
  });
}
