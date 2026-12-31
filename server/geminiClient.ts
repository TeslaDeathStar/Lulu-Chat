import { GoogleGenAI } from '@google/genai';
import { sanitizeUpstreamErrorText } from './sanitize.ts';

let sharedAi: GoogleGenAI | null = null;
let sharedLiveAi: GoogleGenAI | null = null;
let cachedKey = '';

function ensureKey(): string {
  const key = (process.env.GEMINI_API_KEY ?? '').trim();
  if (!key || key === 'MY_GEMINI_API_KEY') {
    const err = new Error(
      'GEMINI_API_KEY is not configured on the server environment. Set it in Settings > Secrets.'
    ) as Error & { status?: number; code?: string };
    err.status = 401;
    err.code = 'MISSING_GEMINI_API_KEY';
    throw err;
  }
  return key;
}

export function getAiClient(): GoogleGenAI {
  const key = ensureKey();
  if (!sharedAi || cachedKey !== key) {
    cachedKey = key;
    sharedAi = new GoogleGenAI({
      apiKey: key,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
    sharedLiveAi = null;
  }
  return sharedAi;
}

export function getLiveAiClient(): GoogleGenAI {
  const key = ensureKey();
  if (!sharedLiveAi || cachedKey !== key) {
    cachedKey = key;
    sharedLiveAi = new GoogleGenAI({
      apiKey: key,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return sharedLiveAi;
}

export function extractUpstreamError(err: unknown): {
  status?: number;
  code?: string;
  message: string;
  rawExcerpt?: string;
} {
  if (!err) return { message: 'Unknown upstream error' };
  if (typeof err === 'string') {
    const clean = sanitizeUpstreamErrorText(err);
    return { message: clean.message, rawExcerpt: clean.rawExcerpt };
  }
  const e = err as Record<string, unknown>;
  const status =
    typeof e.status === 'number'
      ? e.status
      : typeof e.statusCode === 'number'
        ? e.statusCode
        : typeof (e.cause as Record<string, unknown> | undefined)?.status === 'number'
          ? ((e.cause as Record<string, unknown>).status as number)
          : undefined;
  const code =
    typeof e.code === 'string'
      ? e.code
      : typeof (e.cause as Record<string, unknown> | undefined)?.code === 'string'
        ? ((e.cause as Record<string, unknown>).code as string)
        : undefined;
  const rawMessage =
    typeof e.message === 'string' && e.message.trim()
      ? e.message.trim()
      : JSON.stringify(err);
  const preExistingExcerpt = typeof e.rawExcerpt === 'string' ? e.rawExcerpt : undefined;
  const clean = sanitizeUpstreamErrorText(rawMessage, preExistingExcerpt ? undefined : status);
  return {
    status,
    code,
    message: clean.message,
    rawExcerpt: preExistingExcerpt ?? clean.rawExcerpt,
  };
}
