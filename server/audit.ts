import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { AuditLogEntry, UserRole } from '../src/shared/types.ts';

function getAuditDataDir(): string {
  const override = (process.env.LULU_DATA_DIR ?? '').trim();
  return override ? path.resolve(override) : path.resolve(process.cwd(), '.lulu-data');
}

function getAuditPath(): string {
  return path.join(getAuditDataDir(), 'audit.jsonl');
}

const MAX_DETAIL_LEN = 320;
const MAX_LINE_RETENTION = 2000;

function sanitizeAuditString(raw: string | undefined, maxLen = MAX_DETAIL_LEN): string | undefined {
  if (!raw) return undefined;
  // Never log bearer tokens, raw API keys, or cookie values
  const scrubbed = raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/(?:AIza[0-9A-Za-z_-]{20,}|sk-[A-Za-z0-9_-]{20,})/g, '[REDACTED_KEY]')
    .replace(/lulu_session=[^;\s]+/gi, 'lulu_session=[REDACTED]')
    .replace(/[\r\n]+/g, ' ')
    .trim();
  return scrubbed.length > maxLen ? `${scrubbed.slice(0, maxLen)}...` : scrubbed;
}

export interface AuditRecordInput {
  actorUsername: string;
  actorRole?: UserRole;
  sessionHash?: string;
  action: string;
  target?: string;
  outcome: 'allowed' | 'denied' | 'error';
  detail?: string;
}

class AuditLogger {
  record(input: AuditRecordInput): AuditLogEntry {
    const entry: AuditLogEntry = {
      id: `aud-${crypto.randomUUID().slice(0, 12)}`,
      timestamp: new Date().toISOString(),
      actorUsername: sanitizeAuditString(input.actorUsername, 120) || 'anonymous',
      actorRole: input.actorRole,
      sessionHashPrefix: input.sessionHash ? input.sessionHash.slice(0, 12) : undefined,
      action: sanitizeAuditString(input.action, 80) || 'unknown',
      target: sanitizeAuditString(input.target, 160),
      outcome: input.outcome,
      detail: sanitizeAuditString(input.detail, MAX_DETAIL_LEN),
    };

    try {
      const dataDir = getAuditDataDir();
      if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      }
      fs.appendFileSync(getAuditPath(), JSON.stringify(entry) + '\n', {
        encoding: 'utf-8',
        mode: 0o600,
      });
    } catch (err) {
      console.error('Failed to append audit entry:', err);
    }

    return entry;
  }

  listRecent(opts?: { limit?: number; actorUsername?: string }): AuditLogEntry[] {
    const limit = Math.max(1, Math.min(200, opts?.limit ?? 50));
    const filterUser = opts?.actorUsername?.trim().toLowerCase();
    const auditPath = getAuditPath();

    try {
      if (!fs.existsSync(auditPath)) return [];
      const raw = fs.readFileSync(auditPath, 'utf-8');
      const lines = raw.split('\n').filter(Boolean);
      const recentSlice = lines.slice(-MAX_LINE_RETENTION);
      const parsed: AuditLogEntry[] = [];

      for (let i = recentSlice.length - 1; i >= 0; i--) {
        try {
          const item = JSON.parse(recentSlice[i]) as AuditLogEntry;
          if (!item || !item.id || !item.action) continue;
          if (filterUser && item.actorUsername.toLowerCase() !== filterUser) continue;
          parsed.push(item);
          if (parsed.length >= limit) break;
        } catch {
          // skip malformed line
        }
      }
      return parsed;
    } catch {
      return [];
    }
  }
}

export const auditLog = new AuditLogger();
