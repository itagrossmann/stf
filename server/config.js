import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

export const config = {
  rootDir: ROOT_DIR,
  port: Number(process.env.PORT || 4500),
  nodeEnv: process.env.NODE_ENV || 'development',
  isProduction: process.env.NODE_ENV === 'production',
  organizationName: process.env.ORGANIZATION_NAME || 'St Peters Församling',
  sessionSecret: process.env.SESSION_SECRET || '',
  gmailInboxEmail: process.env.GMAIL_INBOX_EMAIL || 'stpeterskyrka12@gmail.com',
  gmailProcessedLabel: process.env.GMAIL_PROCESSED_LABEL || 'Mail Synkad',
  gmailExcludedLabel: process.env.GMAIL_EXCLUDED_LABEL || 'Mail Ej Synkad',
  accountingEmail: process.env.ACCOUNTING_EMAIL || 'ita@itmaskinen.se',
  // 'auto' | 'imap-smtp' | 'gmail-api' | 'gmail-cli'
  gmailSyncMode: process.env.GMAIL_SYNC_MODE || 'auto',
  gmailAccount: process.env.GMAIL_ACCOUNT || '',
  // Google App Password (16-char password from Google Account -> Security -> App passwords)
  gmailAppPassword: (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, ''),
  gmailOAuth: {
    clientId: process.env.GMAIL_CLIENT_ID || '',
    clientSecret: process.env.GMAIL_CLIENT_SECRET || '',
    refreshToken: process.env.GMAIL_REFRESH_TOKEN || '',
  },
  databaseUrl: process.env.DATABASE_URL || '',
  sqlitePath: process.env.SQLITE_PATH || path.join(ROOT_DIR, 'data', 'fakturor.sqlite'),
  uploadDir: process.env.UPLOAD_DIR || path.join(ROOT_DIR, 'data', 'uploads'),
  distDir: path.join(ROOT_DIR, 'dist'),
};

export function hasImapSmtpConfig() {
  return Boolean(config.gmailInboxEmail && config.gmailAppPassword);
}

export function hasCloudGmailConfig() {
  const { clientId, clientSecret, refreshToken } = config.gmailOAuth;
  return Boolean(clientId && clientSecret && refreshToken);
}
