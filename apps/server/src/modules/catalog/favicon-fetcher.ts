import type { FetchFaviconResponse } from '@service-router/contracts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ServerConfig } from '../../config/index.js';
import { validateEntryUrl } from './url-policy.js';

export const FAVICON_ICON_PREFIX = 'favicon:';
export const FAVICON_FILE_PATTERN = /^[a-f0-9]{24}\.(png|ico|svg|webp|jpg|jpeg|gif)$/;

const MAX_HTML_BYTES = 128 * 1024;
const MAX_IMAGE_BYTES = 256 * 1024;
const REQUEST_TIMEOUT_MS = 4_000;
const MAX_REDIRECTS = 3;

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
};

interface DetectedImage {
  ext: string;
  mime: string;
  bytes: Buffer;
}

function sanitizeSvg(rawSvg: string): Buffer | null {
  const trimmed = rawSvg.replace(/^\uFEFF/, '').trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('<!doctype html') || lower.includes('<html')) return null;
  const svgStart = lower.indexOf('<svg');
  if (svgStart < 0 || !lower.includes('</svg>')) return null;

  // Strip executable or external-loading elements/attributes from fetched SVG favicons
  const cleaned = trimmed
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject\b[^>]*>[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(?:xlink:)?href\s*=\s*(?:"\s*(?:javascript:|data:text\/html|https?:)[^"]*"|'\s*(?:javascript:|data:text\/html|https?:)[^']*')/gi, '');

  if (!cleaned.toLowerCase().includes('<svg')) return null;
  const buf = Buffer.from(cleaned, 'utf8');
  return buf.length > 0 && buf.length <= MAX_IMAGE_BYTES ? buf : null;
}

function detectImageFormat(bytes: Buffer, contentType = ''): DetectedImage | null {
  if (bytes.length < 4 || bytes.length > MAX_IMAGE_BYTES) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return { ext: 'png', mime: 'image/png', bytes };
  }

  // ICO / CUR: 00 00 01 00 or 00 00 02 00
  if (
    bytes[0] === 0x00 &&
    bytes[1] === 0x00 &&
    (bytes[2] === 0x01 || bytes[2] === 0x02) &&
    bytes[3] === 0x00
  ) {
    return { ext: 'ico', mime: 'image/x-icon', bytes };
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg', bytes };
  }

  // GIF: GIF8
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return { ext: 'gif', mime: 'image/gif', bytes };
  }

  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: 'webp', mime: 'image/webp', bytes };
  }

  // SVG (either text/svg mime or leading <svg / <?xml)
  const ct = contentType.toLowerCase();
  const headText = bytes.subarray(0, 256).toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase();
  if (ct.includes('svg') || headText.startsWith('<svg') || headText.startsWith('<?xml')) {
    const safeSvg = sanitizeSvg(bytes.toString('utf8'));
    if (safeSvg) return { ext: 'svg', mime: 'image/svg+xml', bytes: safeSvg };
  }

  return null;
}

function decodeDataImageUri(uri: string): DetectedImage | null {
  const match = /^data:(image\/[a-z0-9.+-]+)(?:;charset=[^;,]+)?(;base64)?,([\s\S]+)$/i.exec(uri.trim());
  if (!match) return null;
  const mime = match[1]!.toLowerCase();
  const isBase64 = Boolean(match[2]);
  const payload = match[3]!;
  if (payload.length > MAX_IMAGE_BYTES * 2) return null;
  try {
    const buf = isBase64 ? Buffer.from(payload, 'base64') : Buffer.from(decodeURIComponent(payload), 'utf8');
    return detectImageFormat(buf, mime);
  } catch {
    return null;
  }
}

async function readStreamWithLimit(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  allowTruncate = false,
): Promise<Buffer | null> {
  if (!body) return null;
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        if (allowTruncate) {
          const remain = maxBytes - total;
          if (remain > 0) chunks.push(Buffer.from(value.subarray(0, remain)));
          await reader.cancel().catch(() => {});
          return Buffer.concat(chunks);
        }
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(Buffer.from(value));
      total += value.byteLength;
    }
    return Buffer.concat(chunks);
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

type FetchFn = typeof globalThis.fetch;

async function fetchUrlWithPolicy(
  startUrl: string,
  config: ServerConfig,
  accept: string,
  maxBytes: number,
  allowTruncate = false,
  fetchImpl: FetchFn = globalThis.fetch,
): Promise<{ finalUrl: string; contentType: string; bytes: Buffer } | null> {
  let currentUrl = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    // Re-validate every single hop against admin host/HTTP allowlist (blocks SSRF redirects)
    try {
      validateEntryUrl(currentUrl, config);
    } catch {
      return null;
    }

    let res: Response;
    try {
      res = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          Accept: accept,
          'User-Agent': 'ServiceRouter-Favicon/1.0',
        },
      });
    } catch {
      return null;
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      await res.body?.cancel().catch(() => {});
      if (!loc) return null;
      try {
        currentUrl = new URL(loc, currentUrl).toString();
      } catch {
        return null;
      }
      continue;
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }

    const bytes = await readStreamWithLimit(res.body, maxBytes, allowTruncate);
    if (!bytes || bytes.length === 0) return null;
    return {
      finalUrl: currentUrl,
      contentType: res.headers.get('content-type') ?? '',
      bytes,
    };
  }
  return null;
}

function parseAttr(tag: string, attrName: string): string | null {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const m = re.exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3] ?? '').trim() : null;
}

function extractFaviconCandidates(html: string, baseUrl: string): string[] {
  const scored: Array<{ href: string; score: number }> = [];
  const linkTags = html.match(/<link\b[^>]*>/gi) ?? [];

  for (const tag of linkTags) {
    const rel = (parseAttr(tag, 'rel') ?? '').toLowerCase();
    if (!rel) continue;
    const relTokens = rel.split(/\s+/);
    const isIcon =
      relTokens.includes('icon') ||
      relTokens.includes('apple-touch-icon') ||
      relTokens.includes('apple-touch-icon-precomposed');
    if (!isIcon) continue;

    const rawHref = parseAttr(tag, 'href');
    if (!rawHref) continue;

    let score = 10;
    if (relTokens.includes('icon') && !relTokens.includes('shortcut')) score += 15;
    if (relTokens.includes('apple-touch-icon')) score += 12;
    const type = (parseAttr(tag, 'type') ?? '').toLowerCase();
    if (type.includes('svg') || rawHref.toLowerCase().includes('.svg')) score += 10;
    else if (type.includes('png') || rawHref.toLowerCase().includes('.png')) score += 8;

    if (rawHref.startsWith('data:image/')) {
      scored.push({ href: rawHref, score: score + 5 });
      continue;
    }
    try {
      const resolved = new URL(rawHref, baseUrl).toString();
      scored.push({ href: resolved, score });
    } catch {
      // ignore invalid href
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return Array.from(new Set(scored.map((s) => s.href)));
}

function saveFaviconToDisk(image: DetectedImage, config: ServerConfig): string {
  const hash = crypto.createHash('sha256').update(image.bytes).digest('hex').slice(0, 24);
  const fileName = `${hash}.${image.ext}`;
  fs.mkdirSync(config.faviconDir, { recursive: true });
  const targetPath = path.join(config.faviconDir, fileName);
  if (!fs.existsSync(targetPath)) {
    const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, image.bytes);
    fs.renameSync(tmpPath, targetPath);
  }
  return fileName;
}

/**
 * Fetches a site's favicon strictly within the admin URL allowlist policy,
 * validates image magic bytes, sanitizes SVGs, and caches content-addressed
 * files under config.faviconDir for offline same-origin serving.
 */
export async function fetchAndCacheSiteFavicon(
  rawUrl: string,
  config: ServerConfig,
  fetchImpl: FetchFn = globalThis.fetch,
): Promise<FetchFaviconResponse> {
  // Enforce URL allowlist & baseline safety first (throws AppHttpError on violation)
  const validated = validateEntryUrl(rawUrl, config);
  const parsedStart = new URL(validated.url);

  const candidates: string[] = [];

  // 1. Sniff target page <link rel="...icon..."> (also works if rawUrl directly points to an image)
  const pageRes = await fetchUrlWithPolicy(
    validated.url,
    config,
    'text/html,application/xhtml+xml,image/*;q=0.8,*/*;q=0.1',
    MAX_HTML_BYTES,
    true,
    fetchImpl,
  );
  if (pageRes) {
    const directImage = detectImageFormat(pageRes.bytes, pageRes.contentType);
    if (directImage) {
      const fileName = saveFaviconToDisk(directImage, config);
      return {
        ok: true,
        icon: `${FAVICON_ICON_PREFIX}${fileName}`,
        previewUrl: `/api/favicons/${fileName}`,
        sourceUrl: pageRes.finalUrl,
        contentType: directImage.mime,
      };
    }

    const html = pageRes.bytes.toString('utf8');
    candidates.push(...extractFaviconCandidates(html, pageRes.finalUrl));
    const finalOrigin = new URL(pageRes.finalUrl).origin;
    candidates.push(
      `${finalOrigin}/favicon.ico`,
      `${finalOrigin}/favicon.png`,
      `${finalOrigin}/favicon.svg`,
      `${finalOrigin}/apple-touch-icon.png`,
    );
  }

  // 2. Always include start origin well-known fallback paths
  const startOrigin = parsedStart.origin;
  candidates.push(
    `${startOrigin}/favicon.ico`,
    `${startOrigin}/favicon.png`,
    `${startOrigin}/favicon.svg`,
    `${startOrigin}/apple-touch-icon.png`,
  );

  const uniqueCandidates = Array.from(new Set(candidates)).slice(0, 8);
  for (const cand of uniqueCandidates) {
    if (cand.startsWith('data:image/')) {
      const decoded = decodeDataImageUri(cand);
      if (decoded) {
        const fileName = saveFaviconToDisk(decoded, config);
        return {
          ok: true,
          icon: `${FAVICON_ICON_PREFIX}${fileName}`,
          previewUrl: `/api/favicons/${fileName}`,
          sourceUrl: 'inline:data-uri',
          contentType: decoded.mime,
        };
      }
      continue;
    }

    const iconRes = await fetchUrlWithPolicy(
      cand,
      config,
      'image/avif,image/webp,image/png,image/svg+xml,image/x-icon,image/*;q=0.9,*/*;q=0.1',
      MAX_IMAGE_BYTES,
      false,
      fetchImpl,
    );
    if (!iconRes) continue;
    const img = detectImageFormat(iconRes.bytes, iconRes.contentType);
    if (!img) continue;

    const fileName = saveFaviconToDisk(img, config);
    return {
      ok: true,
      icon: `${FAVICON_ICON_PREFIX}${fileName}`,
      previewUrl: `/api/favicons/${fileName}`,
      sourceUrl: iconRes.finalUrl,
      contentType: img.mime,
    };
  }

  return {
    ok: false,
    reason: '未能从该站点获取到有效图标（目标不可达、需要登录或未提供 favicon），已保留当前图标。',
  };
}

export function readCachedFavicon(
  fileName: string,
  config: ServerConfig,
): { bytes: Buffer; mime: string; isSvg: boolean } | null {
  if (!FAVICON_FILE_PATTERN.test(fileName)) return null;
  const fullPath = path.resolve(config.faviconDir, fileName);
  const rootDir = path.resolve(config.faviconDir);
  if (!fullPath.startsWith(`${rootDir}${path.sep}`)) return null;
  if (!fs.existsSync(fullPath)) return null;
  const ext = path.extname(fileName).slice(1).toLowerCase();
  const mime = MIME_BY_EXT[ext] ?? 'application/octet-stream';
  return {
    bytes: fs.readFileSync(fullPath),
    mime,
    isSvg: ext === 'svg',
  };
}
