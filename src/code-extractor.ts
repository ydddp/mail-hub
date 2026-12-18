export interface ExtractedCode {
  type: 'numeric' | 'alphanumeric' | 'link';
  value: string;
  confidence: number;
  context: string;
}

const CODE_KEYWORDS =
  /验证码|verification|verify|code|otp|pin|passcode|one.?time|确认码|安全码|动态码|captcha/i;

const LINK_KEYWORDS =
  /verify|confirm|activate|token|click|validate|magic|login|auth|reset|unsubscribe/i;

const YEAR_RE = /^(202[0-9]|203[0-9])$/;
const PHONE_CONTEXT = /phone|电话|手机|tel|fax/i;
const MONEY_CONTEXT = /\$|¥|€|£|价格|金额|amount|price|total|fee/i;
const ZIP_CODE_RE = /^\d{5}$/;
const ZIP_CONTEXT = /zip|postal|邮编/i;
const COLON_DIGIT_RE = /[:：]\s*\d/;
const NUMERIC_RE = /\b(\d{4,8})\b/g;
const ALPHANUMERIC_RE = /\b([A-Za-z0-9]{4,10})\b/g;
const ALL_DIGITS_RE = /^\d+$/;
const ALL_ALPHA_RE = /^[A-Za-z]+$/;
const HREF_RE = /href=["']([^"']+)["']/gi;
const UNSUBSCRIBE_RE = /unsubscribe/i;
const STRONG_LINK_RE = /verify|confirm|activate/i;
const MAGIC_LINK_RE = /magic|login.*token|auth.*token/i;
const TOKEN_PARAM_RE = /token=|code=|key=/i;
const HIDDEN_HTML_RE = /<!--[\s\S]*?(?:-->|$)|<(style|script|title)\b[^<>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;
const HTML_TAG_RE = /<[^<>]+>/g;
const STRIP_ENTITY_RE = /&#?\w+;/g;
const WHITESPACE_RE = /\s+/g;
const DECODE_ENTITY_RE = /&(?:#x([0-9a-f]+)|#(\d+)|(amp|quot|lt|gt|apos|#39));/gi;

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  quot: '"',
  lt: '<',
  gt: '>',
  apos: "'",
  '#39': "'",
};

// Plain-text projection only, not an HTML sanitizer. Never replace the original body.
function bodyText(text?: string, html?: string): string {
  if (typeof text === 'string' && /\S/.test(text)) return text;
  if (typeof html !== 'string') return '';
  const visible = html.replace(HIDDEN_HTML_RE, '').replace(HTML_TAG_RE, ' ').replaceAll('&nbsp;', ' ');
  return decodeHtmlEntities(visible)
    .replace(STRIP_ENTITY_RE, '')
    .replace(WHITESPACE_RE, ' ')
    .trim();
}

export function messageExcerpt(text?: string, html?: string): string {
  return bodyText(text, html).slice(0, 200);
}

function decodeHtmlEntities(value: string): string {
  return value.replace(DECODE_ENTITY_RE, (full, hex?: string, dec?: string, named?: string) => {
    if (hex !== undefined || dec !== undefined) {
      const cp = hex !== undefined ? parseInt(hex, 16) : parseInt(dec!, 10);
      if (!Number.isSafeInteger(cp) || cp < 0 || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) {
        return full;
      }
      return String.fromCodePoint(cp);
    }
    return NAMED_ENTITIES[named!.toLowerCase()] ?? full;
  });
}

function extractContext(text: string, pos: number, radius = 40): string {
  const start = Math.max(0, pos - radius);
  const end = Math.min(text.length, pos + radius);
  return text.slice(start, end).trim();
}

function extractNumericCodes(text: string): ExtractedCode[] {
  const results: ExtractedCode[] = [];
  NUMERIC_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = NUMERIC_RE.exec(text)) !== null) {
    const value = match[1];
    const ctx = extractContext(text, match.index);

    if (YEAR_RE.test(value)) continue;
    if (PHONE_CONTEXT.test(ctx)) continue;
    if (MONEY_CONTEXT.test(ctx)) continue;
    if (ZIP_CODE_RE.test(value) && ZIP_CONTEXT.test(ctx)) continue;

    let confidence = 0.3;
    if (CODE_KEYWORDS.test(ctx)) confidence = 0.9;
    if (value.length === 6) confidence += 0.05;
    if (COLON_DIGIT_RE.test(ctx)) confidence += 0.05;

    results.push({ type: 'numeric', value, confidence: Math.min(confidence, 1), context: ctx });
  }

  return results;
}

function extractAlphanumericCodes(text: string): ExtractedCode[] {
  const results: ExtractedCode[] = [];
  ALPHANUMERIC_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = ALPHANUMERIC_RE.exec(text)) !== null) {
    const value = match[1];
    if (ALL_DIGITS_RE.test(value) || ALL_ALPHA_RE.test(value)) continue;

    const ctx = extractContext(text, match.index);
    if (!CODE_KEYWORDS.test(ctx)) continue;

    results.push({
      type: 'alphanumeric',
      value,
      confidence: 0.7,
      context: ctx,
    });
  }

  return results;
}

function extractLinks(html: string): ExtractedCode[] {
  const results: ExtractedCode[] = [];
  HREF_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = HREF_RE.exec(html)) !== null) {
    const url = decodeHtmlEntities(match[1]);
    if (!url.startsWith('http')) continue;
    if (!LINK_KEYWORDS.test(url)) continue;
    if (UNSUBSCRIBE_RE.test(url)) continue;

    let confidence = 0.6;
    if (STRONG_LINK_RE.test(url)) confidence = 0.85;
    if (MAGIC_LINK_RE.test(url)) confidence = 0.8;
    if (TOKEN_PARAM_RE.test(url)) confidence += 0.1;

    results.push({
      type: 'link',
      value: url,
      confidence: Math.min(confidence, 1),
      context: url.slice(0, 80),
    });
  }

  return results;
}

export function extractCodes(email: {
  subject: string;
  text?: string;
  html?: string;
}): ExtractedCode[] {
  const plainText = bodyText(email.text, email.html);
  const fullText = `${email.subject} ${plainText}`;

  const codes: ExtractedCode[] = [
    ...extractNumericCodes(fullText),
    ...extractAlphanumericCodes(fullText),
    ...(email.html ? extractLinks(email.html) : []),
  ];

  codes.sort((a, b) => b.confidence - a.confidence);

  const seen = new Set<string>();
  return codes.filter((c) => {
    if (seen.has(c.value)) return false;
    seen.add(c.value);
    return true;
  });
}
