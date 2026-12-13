import crypto from 'node:crypto';
import fs from 'node:fs/promises';

export async function computeFileHash(filePath) {
  if (!filePath) return null;
  try {
    const buf = await fs.readFile(filePath);
    return crypto.createHash('sha256').update(buf).digest('hex');
  } catch {
    return null;
  }
}
