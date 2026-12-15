import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { config, hasCloudGmailConfig, hasImapSmtpConfig } from '../config.js';
import { computeFileHash } from './fileHash.js';
import { syncViaImap } from './imapSync.js';
import { extractInvoiceMetadata, extractPdfText } from './invoiceParser.js';

const execFileAsync = promisify(execFile);

function runGmailCli(args) {
  const env = { ...process.env };
  if (config.gmailAccount) {
    env.AGY_ACCOUNT = config.gmailAccount;
  }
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

async function isGmailCliAvailable() {
  try {
    await runGmailCli(['--version']);
    return true;
  } catch {
    return false;
  }
}

export async function resolveGmailSyncMode() {
  if (config.gmailSyncMode === 'imap-smtp') {
    return hasImapSmtpConfig() ? 'imap-smtp' : 'unconfigured';
  }
  if (config.gmailSyncMode === 'gmail-api') {
    return hasCloudGmailConfig() ? 'gmail-api' : 'unconfigured';
  }
  if (config.gmailSyncMode === 'gmail-cli') {
    return (await isGmailCliAvailable()) ? 'gmail-cli' : 'unconfigured';
  }
  // auto: prefer simple Google App Password (IMAP/SMTP) when configured, then OAuth API, then local CLI
  if (hasImapSmtpConfig()) return 'imap-smtp';
  if (hasCloudGmailConfig()) return 'gmail-api';
  if (await isGmailCliAvailable()) return 'gmail-cli';
  return 'unconfigured';
}

async function getCloudAccessToken() {
  const { clientId, clientSecret, refreshToken } = config.gmailOAuth;
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Kunde inte förnya Gmail OAuth-token (${res.status}): ${text}`);
  }
  const data = await res.json();
  return data.access_token;
}

function decodeBase64Url(data) {
  if (!data) return Buffer.alloc(0);
  const normalized = data.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(normalized, 'base64');
}

function getHeader(headers = [], name) {
  const found = headers.find((h) => h.name?.toLowerCase() === name.toLowerCase());
  return found ? found.value : '';
}

function collectParts(payload, result = { text: '', attachments: [] }) {
  if (!payload) return result;
  const mime = (payload.mimeType || '').toLowerCase();
  const filename = payload.filename || '';

  if (filename && (payload.body?.attachmentId || payload.body?.data)) {
    const dispHeader = getHeader(payload.headers || [], 'Content-Disposition').toLowerCase();
    const cidHeader = getHeader(payload.headers || [], 'Content-ID');
    result.attachments.push({
      filename,
      mimeType: mime || 'application/octet-stream',
      attachmentId: payload.body.attachmentId || null,
      inlineData: payload.body.data || null,
      size: payload.body?.size || 0,
      isInline: dispHeader.startsWith('inline') || Boolean(cidHeader),
    });
  } else if (mime === 'text/plain' && payload.body?.data) {
    result.text += '\n' + decodeBase64Url(payload.body.data).toString('utf8');
  } else if (mime === 'text/html' && payload.body?.data && !result.text) {
    const html = decodeBase64Url(payload.body.data).toString('utf8');
    result.text += '\n' + html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  }

  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      collectParts(part, result);
    }
  }
  return result;
}

function collectRelevantInvoiceAttachments(attachments = []) {
  const kept = attachments.filter((a) => {
    const lower = (a.filename || '').toLowerCase();
    const m = (a.mimeType || '').toLowerCase();
    if (/\.(p7s|p7m|vcf|ics|asc|sig)$/i.test(lower)) return false;
    if (m.includes('pkcs7') || m === 'text/calendar' || m === 'text/vcard') return false;
    if (m.startsWith('image/') && a.isInline && a.size > 0 && a.size < 15 * 1024) return false;
    return true;
  });
  const priority = (a) => {
    const m = (a.mimeType || '').toLowerCase();
    const n = (a.filename || '').toLowerCase();
    if (m.includes('pdf') || n.endsWith('.pdf')) return 0;
    if (m.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(n)) return 1;
    return 2;
  };
  return kept
    .map((a, idx) => ({ a, idx, p: priority(a) }))
    .sort((x, y) => x.p - y.p || x.idx - y.idx)
    .map((x) => x.a);
}

function sanitizeFilename(name) {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}

async function listAllLabels(mode, cloudToken) {
  try {
    if (mode === 'gmail-api') {
      const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/labels', {
        headers: { Authorization: `Bearer ${cloudToken}` },
      });
      if (res.ok) {
        const data = await res.json();
        return data.labels || [];
      }
    } else {
      const { stdout } = await runGmailCli(['readonly', 'labels', '--json']);
      const trimmed = stdout.trim();
      if (trimmed && trimmed !== 'null') return JSON.parse(trimmed);
    }
  } catch (err) {
    console.warn('[gmailSync] Kunde inte läsa etiketter:', err.message);
  }
  return [];
}

async function resolveLabelId(mode, cloudToken, labelName, { createIfMissing = false, cachedLabels = null } = {}) {
  if (!labelName) return null;
  try {
    const labels = cachedLabels || (await listAllLabels(mode, cloudToken));
    const found = labels.find((l) => l.name?.toLowerCase() === labelName.toLowerCase());
    if (found?.id) return found.id;
    if (!createIfMissing) return null;

    // Create label if missing
    if (mode === 'gmail-api') {
      const createRes = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/labels', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cloudToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: labelName,
          labelListVisibility: 'labelShow',
          messageListVisibility: 'show',
        }),
      });
      if (createRes.ok) {
        const created = await createRes.json();
        return created.id || null;
      }
    } else {
      const { stdout } = await runGmailCli(['mutate', 'create-label', labelName, '--json']);
      const created = JSON.parse(stdout.trim());
      return created?.id || null;
    }
  } catch (err) {
    console.warn(`[gmailSync] Kunde inte hitta/skapa etiketten "${labelName}":`, err.message);
  }
  return null;
}

async function moveMessageToLabel(mode, cloudToken, msgId, addLabelId, extraRemoveLabelIds = []) {
  if (!msgId || !addLabelId) return false;
  const removeIds = Array.from(new Set(['INBOX', ...extraRemoveLabelIds.filter(Boolean)]));
  try {
    if (mode === 'gmail-api') {
      const res = await fetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(msgId)}/modify`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cloudToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            addLabelIds: [addLabelId],
            removeLabelIds: removeIds,
          }),
        }
      );
      return res.ok;
    } else {
      await runGmailCli([
        'mutate',
        'batch-modify',
        msgId,
        '--add-labels',
        addLabelId,
        '--remove-labels',
        removeIds.join(','),
      ]);
      return true;
    }
  } catch (err) {
    console.warn(`[gmailSync] Kunde inte flytta mejl ${msgId} till etikett ${addLabelId}:`, err.message);
    return false;
  }
}

/**
 * Moves a Gmail message out of INBOX into "Mail Ej Synkad" so it is treated as handled
 * and will not be picked up on future syncs.
 */
export async function markMessageAsExcluded(msgId) {
  if (!msgId) return false;
  try {
    const mode = await resolveGmailSyncMode();
    if (mode === 'unconfigured') return false;
    const cloudToken = mode === 'gmail-api' ? await getCloudAccessToken() : null;
    const excludedLabelId = await resolveLabelId(mode, cloudToken, config.gmailExcludedLabel, {
      createIfMissing: true,
    });
    if (!excludedLabelId) return false;
    return moveMessageToLabel(mode, cloudToken, msgId, excludedLabelId);
  } catch (err) {
    console.warn(`[gmailSync] Kunde inte flytta mejl ${msgId} till ${config.gmailExcludedLabel}:`, err.message);
    return false;
  }
}

/**
 * Syncs supplier invoices from stpeterskyrka12@gmail.com.
 * Only imports unhandled emails (in:inbox with NO user labels: neither Mail Synkad, Mail Ej Synkad, nor other user tags).
 */
export async function syncGmailInvoices(
  store,
  { includeAllInbox = false, max = 30, forceMessageIds = [] } = {}
) {
  const mode = await resolveGmailSyncMode();
  if (mode === 'unconfigured') {
    throw new Error(
      'Ingen Gmail-anslutning är konfigurerad. Ange GMAIL_APP_PASSWORD (enklast i molnet) eller Gmail OAuth-nycklar, eller kör lokalt med Gmail-CLI.'
    );
  }
  if (mode === 'imap-smtp') {
    return syncViaImap(store, { includeAllInbox, max, forceMessageIds });
  }

  await fs.mkdir(config.uploadDir, { recursive: true });
  const forceIds = Array.isArray(forceMessageIds) ? forceMessageIds.filter(Boolean) : [];
  const forceSet = new Set(forceIds);

  // Inspect ALL unhandled emails in INBOX (no user labels) so non-invoice emails can also be moved to "Mail Ej Synkad"
  const query = 'in:inbox has:nouserlabels';

  let messageRefs = [];
  let cloudToken = null;

  if (mode === 'gmail-api') {
    cloudToken = await getCloudAccessToken();
    if (forceIds.length === 0) {
      const url = `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent(query)}&maxResults=${max}`;
      const res = await fetch(url, { headers: { Authorization: `Bearer ${cloudToken}` } });
      if (!res.ok) {
        throw new Error(`Gmail API list misslyckades (${res.status}): ${await res.text()}`);
      }
      const data = await res.json();
      messageRefs = data.messages || [];
    }
  } else if (forceIds.length === 0) {
    const { stdout } = await runGmailCli(['readonly', 'search', query, '--max', String(max), '--json']);
    const trimmed = stdout.trim();
    if (trimmed && trimmed !== 'null') {
      messageRefs = JSON.parse(trimmed);
    }
  }

  // If user explicitly chose "Importera ändå" for specific message IDs, fetch those directly
  if (forceIds.length > 0) {
    messageRefs = forceIds.map((id) => ({ id }));
  }

  const allLabels = await listAllLabels(mode, cloudToken);
  const userLabelIdSet = new Set(allLabels.filter((l) => l.type === 'user').map((l) => l.id));
  const targetLabelName = config.gmailProcessedLabel;
  const excludedLabelName = config.gmailExcludedLabel;
  const targetLabelId = await resolveLabelId(mode, cloudToken, targetLabelName, {
    createIfMissing: true,
    cachedLabels: allLabels,
  });
  const excludedLabelId = await resolveLabelId(mode, cloudToken, excludedLabelName, {
    createIfMissing: true,
    cachedLabels: allLabels,
  });

  const imported = [];
  const duplicates = [];
  let movedCount = 0;
  let movedExcludedCount = 0;
  let skippedExisting = 0;
  let skippedExcluded = 0;
  let skippedNonInvoice = 0;

  for (const ref of messageRefs) {
    const msgId = ref.id;
    if (!msgId) continue;

    const existing = await store.findInvoiceByGmailId(msgId);
    if (existing) {
      skippedExisting++;
      // If an already-imported invoice is still sitting in INBOX, move it to "Mail Synkad"
      if (targetLabelId) {
        const moved = await moveMessageToLabel(mode, cloudToken, msgId, targetLabelId);
        if (moved) movedCount++;
      }
      continue;
    }

    let message;
    if (mode === 'gmail-api') {
      const res = await fetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(msgId)}?format=full`,
        { headers: { Authorization: `Bearer ${cloudToken}` } }
      );
      if (!res.ok) continue;
      message = await res.json();
    } else {
      const { stdout } = await runGmailCli(['readonly', 'get', msgId, '--json']);
      message = JSON.parse(stdout);
    }

    // Double-check message labels unless explicitly force-imported by user:
    // NEVER import already-handled messages (must be in INBOX and have NO user labels)
    const msgLabels = Array.isArray(message?.labelIds) ? message.labelIds : [];
    const hasAnyUserLabel = msgLabels.some((id) => userLabelIdSet.has(id));
    if (!forceSet.has(msgId) && (!msgLabels.includes('INBOX') || hasAnyUserLabel)) {
      skippedExcluded++;
      continue;
    }

    const headers = message?.payload?.headers || [];
    const from = getHeader(headers, 'From');
    const subject = getHeader(headers, 'Subject') || '(Inget ämne)';
    const dateHeader = getHeader(headers, 'Date');
    const receivedAt = message.internalDate
      ? new Date(Number(message.internalDate)).toISOString()
      : dateHeader
      ? new Date(dateHeader).toISOString()
      : new Date().toISOString();

    const parsed = collectParts(message.payload);
    const relevantAttachments = collectRelevantInvoiceAttachments(parsed.attachments);
    const hasInvoiceAttachment = relevantAttachments.some(
      (a) =>
        a.mimeType.includes('pdf') ||
        a.mimeType.startsWith('image/') ||
        /\.(pdf|png|jpe?g|webp)$/i.test(a.filename)
    );
    const hasInvoiceKeyword = /faktura|invoice|betalning|avi\b|kvitto|p[åa]minnelse/i.test(
      `${subject}\n${parsed.text}`
    );
    const isGoogleSystem = /accounts\.google\.com|no-reply@google\.com/i.test(from);

    // Non-invoice emails (no invoice attachment & no invoice keywords, or Google system emails without attachment):
    // Do NOT import — move directly to "Mail Ej Synkad"!
    if (!includeAllInbox && !forceSet.has(msgId) && (isGoogleSystem || (!hasInvoiceAttachment && !hasInvoiceKeyword))) {
      skippedNonInvoice++;
      if (excludedLabelId) {
        const moved = await moveMessageToLabel(mode, cloudToken, msgId, excludedLabelId);
        if (moved) movedExcludedCount++;
      }
      continue;
    }

    const savedAttachments = [];
    const savedFullPaths = [];
    const pdfTexts = [];

    for (let attIdx = 0; attIdx < relevantAttachments.length; attIdx++) {
      const att = relevantAttachments[attIdx];
      const safeName = `${msgId.slice(0, 10)}-${attIdx + 1}-${sanitizeFilename(att.filename)}`;
      const fullPath = path.join(config.uploadDir, safeName);

      if (att.inlineData) {
        await fs.writeFile(fullPath, decodeBase64Url(att.inlineData));
      } else if (att.attachmentId) {
        if (mode === 'gmail-api') {
          const attRes = await fetch(
            `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(msgId)}/attachments/${encodeURIComponent(att.attachmentId)}`,
            { headers: { Authorization: `Bearer ${cloudToken}` } }
          );
          if (attRes.ok) {
            const attJson = await attRes.json();
            await fs.writeFile(fullPath, decodeBase64Url(attJson.data));
          } else {
            continue;
          }
        } else {
          await runGmailCli(['readonly', 'download-attachment', msgId, att.attachmentId, fullPath]);
        }
      } else {
        continue;
      }

      savedFullPaths.push(fullPath);
      const hash = await computeFileHash(fullPath);

      if (att.mimeType.includes('pdf') || att.filename.toLowerCase().endsWith('.pdf')) {
        const textChunk = await extractPdfText(fullPath);
        if (textChunk) pdfTexts.push(textChunk);
      }

      savedAttachments.push({
        filename: att.filename,
        storage_path: safeName,
        mime_type: att.mimeType,
        file_hash: hash,
      });
    }

    const primaryAtt = savedAttachments[0] || null;
    const pdfText = pdfTexts.join('\n\n');

    const meta = extractInvoiceMetadata({
      text: `${pdfText}\n${parsed.text}`,
      subject,
      from,
      filename: primaryAtt?.filename || '',
    });

    // Duplicate detection across all file hashes, OCR number, invoice number, and filename+amount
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
      // Remove downloaded temp files and move duplicate email out of INBOX to "Mail Ej Synkad"
      for (const fp of savedFullPaths) {
        await fs.unlink(fp).catch(() => {});
      }
      if (excludedLabelId) {
        const moved = await moveMessageToLabel(mode, cloudToken, msgId, excludedLabelId);
        if (moved) movedExcludedCount++;
      }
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
        email_snippet: message.snippet || parsed.text.trim().slice(0, 260),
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

    // Move imported invoice email to "Mail Synkad" (removing INBOX and any "Mail Ej Synkad" if force-imported)
    if (targetLabelId) {
      const moved = await moveMessageToLabel(
        mode,
        cloudToken,
        msgId,
        targetLabelId,
        excludedLabelId ? [excludedLabelId] : []
      );
      if (moved) movedCount++;
    }

    imported.push(created);
  }

  const syncedAt = new Date().toISOString();
  const summary = {
    mode,
    inboxEmail: config.gmailInboxEmail,
    processedLabel: targetLabelName,
    excludedLabel: excludedLabelName,
    checkedCount: messageRefs.length,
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
