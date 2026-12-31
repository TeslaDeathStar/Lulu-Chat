const HTML_TAG_PATTERN = /<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>]|<\/(html|body|div|p|h1|title)>/i;

export function sanitizeFilename(raw: string | undefined): string {
  const base = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/]+/g, '_')
    .replace(/\.\.+/g, '.')
    .replace(/[<>:"|?*]/g, '_')
    .trim();
  const collapsed = base.replace(/^_+|_+$/g, '').slice(0, 120);
  return collapsed || 'attachment';
}

export function sanitizeTextOutput(raw: string, maxLen = 1200): string {
  const cleaned = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen)}… [truncated ${cleaned.length - maxLen} chars]`;
}

function decodeMinimalEntities(str: string): string {
  return str
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

export function sanitizeUpstreamErrorText(
  rawBody: string,
  status?: number,
  statusText?: string
): { message: string; rawExcerpt?: string } {
  const trimmed = (rawBody ?? '').trim();
  const statusPrefix = status ? `HTTP ${status}${statusText ? ` ${statusText}` : ''}` : '';

  if (!trimmed) {
    return { message: statusPrefix || 'Upstream service returned an empty error response.' };
  }

  // If the upstream returned an HTML error page (e.g., nginx/Cloudflare/proxy 500/502/503),
  // never dump raw HTML into the main error message.
  if (HTML_TAG_PATTERN.test(trimmed)) {
    const titleMatch = trimmed.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const h1Match = trimmed.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    const titleText = titleMatch ? decodeMinimalEntities(titleMatch[1].replace(/\s+/g, ' ').trim()) : '';
    const h1Text = h1Match ? decodeMinimalEntities(h1Match[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()) : '';

    const plainText = decodeMinimalEntities(
      trimmed
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    );

    const headline = titleText || h1Text || plainText.slice(0, 140) || 'HTML error page returned by upstream proxy';
    const summary = statusPrefix
      ? `${statusPrefix} — ${headline} (upstream returned an HTML error page)`
      : `${headline} (upstream returned an HTML error page)`;

    return {
      message: summary.slice(0, 320),
      rawExcerpt: sanitizeTextOutput(plainText || trimmed, 400),
    };
  }

  // Try extracting structured JSON error message if present
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const nestedErr = parsed.error as Record<string, unknown> | string | undefined;
      let extracted = '';
      if (typeof nestedErr === 'string') {
        extracted = nestedErr;
      } else if (nestedErr && typeof nestedErr === 'object' && typeof nestedErr.message === 'string') {
        extracted = nestedErr.message;
      } else if (typeof parsed.message === 'string') {
        extracted = parsed.message;
      } else if (typeof parsed.detail === 'string') {
        extracted = parsed.detail;
      }
      if (extracted) {
        const msg = statusPrefix ? `${statusPrefix}: ${extracted}` : extracted;
        return { message: sanitizeTextOutput(msg, 600) };
      }
    } catch {
      // fall through to plain text truncation
    }
  }

  const combined = statusPrefix ? `${statusPrefix}: ${trimmed}` : trimmed;
  if (combined.length > 500) {
    return {
      message: `${combined.slice(0, 420)}…`,
      rawExcerpt: sanitizeTextOutput(trimmed, 800),
    };
  }
  return { message: sanitizeTextOutput(combined, 500) };
}
