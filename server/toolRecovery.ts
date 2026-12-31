import crypto from 'node:crypto';
import type { ToolRiskLevel, ToolSecurityTier } from '../src/shared/types.ts';

export const MAX_TOOL_ROUNDS = 12;
export const MAX_TOOL_ATTEMPTS = 32;
export const MAX_REPAIRABLE_FAILURES = 6;

export const RECOVERY_FOLLOWUP = 'Server recovery instruction for the same user request: the previous tool action did not establish the requested result. If another authorized tool or corrected argument could help, try it now. Use an available, permitted web-search capability for troubleshooting when useful, without exposing secrets or private targets. Verify results. If no safe route remains, stop with the exact unmet prerequisite. Do not repeat a failed invocation unchanged, bypass a denial, or replay any write or uncertain side effect.';

export type FailureStage = 'missing' | 'invalid_arguments' | 'execution' | 'denied' | 'pending' | 'cancelled';

export interface FailureContext {
  stage: FailureStage;
  toolName: string;
  builtin: boolean;
  riskLevel: ToolRiskLevel;
  securityTier: ToolSecurityTier;
  args: Record<string, unknown>;
  error?: string;
  output?: unknown;
}

const POLICY_FAILURE = /(?:\b(?:401|403|429)\b|not authori[sz]ed|unauthori[sz]ed|authentication required|permission denied|access denied|\bdenied\b|\bforbidden\b|not permitted|allowlist|allow-list|policy|\bblocked\b|approval[_ ](?:pending|required|denied)|requires? (?:an? )?.*approval|credential|rate limit|quota|\bcancell?ed\b|\baborted\b|outside (?:the )?(?:allowed|configured|authorized)|scope violation)/i;

/** A failed remote response may carry a security denial in structuredContent or text even when its top-level error is generic. */
function failureEvidence(output: unknown): string {
  if (!output || typeof output !== 'object') return typeof output === 'string' ? output.slice(0, 3000) : '';
  const obj = output as Record<string, unknown>;
  const candidates: unknown[] = [];
  for (const value of [obj, obj.structuredContent]) {
    if (!value || typeof value !== 'object') continue;
    const v = value as Record<string, unknown>;
    candidates.push(v.state, v.status, v.error, v.message, v.reason, v.detail, v.code);
  }
  if (Array.isArray(obj.content)) {
    for (const part of obj.content.slice(0, 8)) {
      if (part && typeof part === 'object') candidates.push((part as Record<string, unknown>).text);
    }
  }
  return candidates.filter((v): v is string | number => typeof v === 'string' || typeof v === 'number')
    .map(v => String(v).slice(0, 1500)).join(' ').slice(0, 6000);
}

/** Only an undispatched argument/missing-tool error or a known observational operation may be recovered. */
export function mayAttemptAlternative(f: FailureContext): boolean {
  if (f.stage === 'missing' || f.stage === 'invalid_arguments') return true;
  if (f.stage !== 'execution') return false;
  if (POLICY_FAILURE.test((f.error ?? '') + ' ' + failureEvidence(f.output))) return false;
  if (f.builtin && f.toolName === 'net_check') return true; // bounded observation, still individually approved and allowlisted
  if (f.builtin && f.toolName === 'http_request') {
    const method = typeof f.args.method === 'string' ? f.args.method.trim().toUpperCase() : 'GET';
    return method === 'GET' || method === 'HEAD';
  }
  return f.riskLevel === 'read_only' && f.securityTier === 1;
}

function sortedJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedJson);
  if (value && typeof value === 'object') {
    const src = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(src).sort().map(key => [key, sortedJson(src[key])]));
  }
  return value;
}

function fingerprint(name: string, args: Record<string, unknown>): string {
  return crypto.createHash('sha256').update(JSON.stringify([name, sortedJson(args)])).digest('hex');
}
export type AttemptDecision =
  | { allowed: true; key: string }
  | { allowed: false; retryable: boolean; error: string };

export class ToolWorkRecovery {
  private attempts = 0;
  private failures = 0;
  private failedKeys = new Set<string>();
  private unresolved = false;
  private followupSent = false;
  private blocked = false;

  start(name: string, args: Record<string, unknown>): AttemptDecision {
    if (this.blocked || this.attempts >= MAX_TOOL_ATTEMPTS) {
      this.blocked = true;
      return { allowed: false, retryable: false, error: 'The bounded tool-attempt limit or a hard stop was reached; report the remaining blocker.' };
    }
    this.attempts++;
    const key = fingerprint(name, args);
    if (this.failedKeys.has(key)) {
      const retryable = this.noteFailure(key, true);
      return { allowed: false, retryable, error: 'The identical failed invocation was not dispatched again. Correct its inputs or choose a different authorized approach.' };
    }
    return { allowed: true, key };
  }

  noteFailure(key: string, recoverable: boolean): boolean {
    this.failedKeys.add(key);
    this.failures++;
    this.unresolved = true;
    const retryable = recoverable && this.failures < MAX_REPAIRABLE_FAILURES && this.attempts < MAX_TOOL_ATTEMPTS;
    if (!retryable) this.blocked = true;
    return retryable;
  }

  success(): void { this.unresolved = false; }
  halt(): void { this.blocked = true; }
  shouldRequestAlternative(): boolean {
    if (this.blocked || !this.unresolved || this.followupSent) return false;
    this.followupSent = true;
    return true;
  }
}

export function recoveryMessage(retryable: boolean): string {
  return retryable
    ? 'This failure may be investigated. Continue the same request with corrected arguments or another advertised authorized tool; when available and allowed, research a solution. Verify the outcome. Do not repeat this invocation unchanged.'
    : 'Stop this tool workflow and report the exact blocker or pending approval; do not substitute another tool to bypass it.';
}
