import type { ServerConfig } from '../../config/index.js';
import { badRequestError } from '../../http/errors.js';

export interface ValidatedEntryUrl {
  url: string;
  host: string;
  port: number | null;
  protocol: 'https:' | 'http:';
  isLegacyHttp: boolean;
}

const SENSITIVE_QUERY_KEYS = new Set([
  'password',
  'passwd',
  'pwd',
  'pass',
  'token',
  'access_token',
  'auth_token',
  'api_key',
  'apikey',
  'secret',
  'key',
  'private_key',
  'credential',
  'authorization',
  'session',
  'session_id',
]);

function parseIpv4(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

function matchesCidr(hostname: string, cidr: string): boolean {
  const slash = cidr.indexOf('/');
  if (slash === -1) return false;
  const baseIp = parseIpv4(cidr.slice(0, slash));
  const prefix = Number(cidr.slice(slash + 1));
  if (baseIp === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  const hostIp = parseIpv4(hostname);
  if (hostIp === null) return false;
  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return ((hostIp & mask) >>> 0) === ((baseIp & mask) >>> 0);
}

function matchesPattern(hostname: string, pattern: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const pat = pattern.toLowerCase().trim().replace(/^\[|\]$/g, '');
  if (!pat) return false;
  if (pat === '*') return true;
  if (pat.includes('/')) {
    return matchesCidr(host, pat);
  }
  if (pat.startsWith('*.')) {
    const suffix = pat.slice(1); // '.intra.example'
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  if (pat.includes('*')) {
    // Convert wildcard glob like 10.*.*.* to regex safely
    const escaped = pat.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '[^.]+');
    return new RegExp(`^${escaped}$`).test(host);
  }
  return host === pat;
}

export function validateEntryUrl(rawUrl: string, config: ServerConfig): ValidatedEntryUrl {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 512) {
    throw badRequestError('入口地址长度必须在 1 到 512 字符之间', 'INVALID_URL');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw badRequestError('请输入合法的 URL 地址', 'INVALID_URL');
  }

  // Reject userinfo (https://user:pass@host)
  if (parsed.username || parsed.password) {
    throw badRequestError('禁止在入口地址中包含用户名或密码', 'URL_USERINFO_FORBIDDEN');
  }

  // Only allow https: or explicitly allowlisted legacy http:
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw badRequestError('仅支持 HTTPS 协议（或管理员明确放行的内网遗留 HTTP 主机）', 'URL_PROTOCOL_FORBIDDEN');
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname) {
    throw badRequestError('入口地址缺少目标主机名', 'INVALID_URL');
  }

  // Optional strict mode: reject obvious credential-carrying query/fragment params when enabled in URL policy
  if (config.blockSensitiveUrlParams) {
    for (const [k] of parsed.searchParams.entries()) {
      if (SENSITIVE_QUERY_KEYS.has(k.toLowerCase())) {
        throw badRequestError(
          `当前入口策略已开启敏感参数拦截，禁止包含字段 (${k})；如需登记此类内网链接，可在「系统管理 → 入口策略」关闭该开关`,
          'URL_SENSITIVE_PARAM_FORBIDDEN',
        );
      }
    }

    if (parsed.hash && /(password|token|secret|apikey|api_key)=/i.test(parsed.hash)) {
      throw badRequestError(
        '当前入口策略已开启敏感参数拦截，禁止在 URL 片段中包含敏感字段；如需放行可在「系统管理 → 入口策略」关闭该开关',
        'URL_SENSITIVE_HASH_FORBIDDEN',
      );
    }
  }

  const isLegacyHttp = parsed.protocol === 'http:';
  if (isLegacyHttp) {
    const httpAllowed =
      (config.allowHttpForAllowedHosts &&
        config.allowedHostPatterns.some((p) => matchesPattern(hostname, p))) ||
      config.legacyHttpHosts.some((p) => matchesPattern(hostname, p));
    if (!httpAllowed) {
      throw badRequestError(
        `主机 ${hostname} 未在 HTTP 放行白名单内；请改用 HTTPS，或在「系统管理 → 入口策略」放行该主机或网段`,
        'HTTP_HOST_NOT_ALLOWED',
      );
    }
  } else {
    const hostAllowed = config.allowedHostPatterns.some((p) => matchesPattern(hostname, p));
    if (!hostAllowed) {
      throw badRequestError(
        `目标主机 ${hostname} 不在允许的内网域名或网段范围内；请在「系统管理 → 入口策略」添加规则`,
        'HOST_NOT_ALLOWED',
      );
    }
  }

  const port = parsed.port ? Number.parseInt(parsed.port, 10) : null;
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw badRequestError('入口端口无效', 'INVALID_URL_PORT');
  }

  // Normalized URL
  const normalizedUrl = parsed.href;
  return {
    url: normalizedUrl,
    host: port ? `${hostname}:${port}` : hostname,
    port,
    protocol: parsed.protocol,
    isLegacyHttp,
  };
}

const TEMPLATE_PARAM_RE = /\{([a-zA-Z][a-zA-Z0-9_]{0,31})\}/g;
const SENSITIVE_PARAM_PATTERN =
  /(^|_)(password|passwd|pwd|pass|token|secret|apikey|api_key|private_key|credential|authorization|session|session_id|cookie|totp|otp|access_key|secret_key|sign_key|key)$/i;

export function isSensitiveTemplateKey(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return SENSITIVE_QUERY_KEYS.has(lower) || SENSITIVE_PARAM_PATTERN.test(lower);
}

export interface ValidatedQuickLinkTemplate {
  urlTemplate: string;
  host: string;
  origin: string;
  paramNames: string[];
  isLegacyHttp: boolean;
}

/**
 * 校验参数化 URL 模板：
 * 1. 禁止在协议、认证段、主机或端口中放置变量占位符，防止开放重定向与主机注入；
 * 2. 强制要求至少包含 1 个合法 {param} 占位符（最多 6 个）；
 * 3. 严格禁止将密码、令牌、密钥等敏感字段作为占位符名、查询参数或 hash 参数（不受全局开关放宽）；
 * 4. 校验模板主机必须属于当前团队已登记的有效入口主机且通过入口 URL 安全策略。
 */
export function validateQuickLinkTemplate(
  rawTemplate: string,
  config: ServerConfig,
  registeredHosts: Set<string>,
): ValidatedQuickLinkTemplate {
  const trimmed = rawTemplate.trim();
  if (!trimmed || trimmed.length > 512) {
    throw badRequestError('URL 模板长度必须在 1 到 512 字符之间', 'INVALID_URL_TEMPLATE');
  }

  // 禁止协议与主机段包含任何花括号变量，确保目标源站绝对固定
  const schemeEnd = trimmed.indexOf('://');
  if (schemeEnd === -1) {
    throw badRequestError('URL 模板必须以 https:// 或 http:// 开头', 'INVALID_URL_TEMPLATE');
  }
  const rest = trimmed.slice(schemeEnd + 3);
  const pathStartIdx = rest.search(/[/?#]/);
  const authority = pathStartIdx === -1 ? rest : rest.slice(0, pathStartIdx);
  if (!authority || authority.includes('{') || authority.includes('}') || authority.includes('@')) {
    throw badRequestError(
      '参数占位符仅允许放在路径或查询参数中，禁止动态拼接主机名、端口或凭据信息',
      'TEMPLATE_HOST_DYNAMIC_FORBIDDEN',
    );
  }

  // 检查是否存在未闭合或非法格式的花括号
  const strippedValid = trimmed.replace(TEMPLATE_PARAM_RE, '');
  if (strippedValid.includes('{') || strippedValid.includes('}')) {
    throw badRequestError(
      '占位符格式无效，请使用 {orderNo} 形式（字母开头，仅含字母、数字或下划线）',
      'INVALID_TEMPLATE_PLACEHOLDER',
    );
  }

  const paramNames: string[] = [];
  for (const m of trimmed.matchAll(TEMPLATE_PARAM_RE)) {
    const name = m[1]!;
    if (isSensitiveTemplateKey(name)) {
      throw badRequestError(
        `安全策略禁止将敏感字段「${name}」作为 URL 模板参数；密码与密钥请使用凭据中心鉴权取用`,
        'TEMPLATE_SENSITIVE_PARAM_FORBIDDEN',
      );
    }
    if (!paramNames.includes(name)) paramNames.push(name);
  }
  if (paramNames.length === 0) {
    throw badRequestError(
      '参数化快捷入口至少需要包含 1 个参数占位符（例如 ?traceId={traceId} 或 /detail/{orderNo}）',
      'TEMPLATE_NO_PLACEHOLDER',
    );
  }
  if (paramNames.length > 6) {
    throw badRequestError('单个 URL 模板最多支持 6 个参数占位符', 'TEMPLATE_TOO_MANY_PARAMS');
  }

  // 使用无害占位值替换后，先执行标准入口协议/域名校验，再执行参数化模板强制敏感键拦截（不受全局开关放宽）
  const sampleUrl = trimmed.replace(TEMPLATE_PARAM_RE, 'srparam0');
  const validated = validateEntryUrl(sampleUrl, { ...config, blockSensitiveUrlParams: false });
  const parsedSample = new URL(validated.url);

  for (const [k] of parsedSample.searchParams.entries()) {
    if (isSensitiveTemplateKey(k)) {
      throw badRequestError(
        `安全策略禁止在参数化模板查询串中包含敏感字段 (${k})；密码与密钥请使用凭据中心鉴权取用`,
        'TEMPLATE_SENSITIVE_PARAM_FORBIDDEN',
      );
    }
  }
  if (parsedSample.hash && /(password|passwd|pwd|token|secret|apikey|api_key|credential)=/i.test(parsedSample.hash)) {
    throw badRequestError(
      '安全策略禁止在参数化模板锚点中包含敏感字段',
      'TEMPLATE_SENSITIVE_PARAM_FORBIDDEN',
    );
  }

  // 首版强制限制模板主机必须为当前团队已登记的有效入口主机
  const normalizedHost = validated.host.toLowerCase();
  if (!registeredHosts.has(normalizedHost)) {
    throw badRequestError(
      `模板主机 ${validated.host} 尚未在本团队服务目录中登记；参数化快捷入口仅限使用已登记的内网主机`,
      'TEMPLATE_HOST_NOT_REGISTERED',
    );
  }

  return {
    urlTemplate: trimmed,
    host: validated.host,
    origin: parsedSample.origin,
    paramNames,
    isLegacyHttp: validated.isLegacyHttp,
  };
}

/**
 * 安全渲染参数化 URL 模板：
 * - 强制对每个参数值进行 encodeURIComponent 编码；
 * - 拒绝控制字符及路径穿越段（..）；
 * - 渲染后核验源站未发生漂移，并再次执行入口 URL 安全策略校验。
 */
export function renderQuickLinkTemplate(
  urlTemplate: string,
  params: Record<string, string>,
  config: ServerConfig,
): ValidatedEntryUrl {
  const schemeEnd = urlTemplate.indexOf('://');
  if (schemeEnd === -1) {
    throw badRequestError('URL 模板无效', 'INVALID_URL_TEMPLATE');
  }
  const sampleOrigin = new URL(urlTemplate.replace(TEMPLATE_PARAM_RE, 'srparam0')).origin;
  const queryOrHashIdx = urlTemplate.search(/[?#]/);

  const rendered = urlTemplate.replace(TEMPLATE_PARAM_RE, (_full, name: string, offset: number) => {
    const rawVal = params[name];
    if (typeof rawVal !== 'string' || !rawVal.trim()) {
      throw badRequestError(`请填写参数「${name}」`, 'MISSING_TEMPLATE_PARAM');
    }
    const val = rawVal.trim();
    if (val.length > 160) {
      throw badRequestError(`参数「${name}」长度不能超过 160 个字符`, 'INVALID_TEMPLATE_PARAM');
    }
    if (/[\r\n\0]/.test(val)) {
      throw badRequestError(`参数「${name}」包含非法控制字符`, 'INVALID_TEMPLATE_PARAM');
    }
    const isInPath = queryOrHashIdx === -1 || offset < queryOrHashIdx;
    if (isInPath && (val === '.' || val === '..' || val.includes('..') || val.includes('/') || val.includes('\\'))) {
      throw badRequestError(
        `路径参数「${name}」禁止包含路径分隔符或相对路径片段`,
        'INVALID_TEMPLATE_PATH_PARAM',
      );
    }
    return encodeURIComponent(val);
  });

  const validated = validateEntryUrl(rendered, { ...config, blockSensitiveUrlParams: true });
  const finalOrigin = new URL(validated.url).origin;
  if (finalOrigin !== sampleOrigin) {
    throw badRequestError('渲染后的目标主机发生异常漂移，已拦截', 'TEMPLATE_ORIGIN_MISMATCH');
  }
  return validated;
}
