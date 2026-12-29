import type { EntryStatus } from '@service-router/contracts';
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { TLSSocket } from 'node:tls';
import type { ServerConfig } from '../../config/index.js';
import { AppHttpError } from '../../http/errors.js';
import { validateEntryUrl } from './url-policy.js';

const privateRanges = new BlockList();
privateRanges.addSubnet('10.0.0.0', 8);
privateRanges.addSubnet('172.16.0.0', 12);
privateRanges.addSubnet('192.168.0.0', 16);
privateRanges.addSubnet('fc00::', 7, 'ipv6');

const loopbackRanges = new BlockList();
loopbackRanges.addSubnet('127.0.0.0', 8);
loopbackRanges.addAddress('::1', 'ipv6');

// 无论是否放开外部探测，始终禁止访问云元数据、链路本地、未指定、多播与保留地址。
const forbiddenProbeRanges = new BlockList();
forbiddenProbeRanges.addSubnet('0.0.0.0', 8);
forbiddenProbeRanges.addSubnet('169.254.0.0', 16);
forbiddenProbeRanges.addAddress('100.100.100.200');
forbiddenProbeRanges.addSubnet('192.0.0.0', 24);
forbiddenProbeRanges.addSubnet('224.0.0.0', 4);
forbiddenProbeRanges.addSubnet('240.0.0.0', 4);
forbiddenProbeRanges.addAddress('::', 'ipv6');
forbiddenProbeRanges.addSubnet('fe80::', 10, 'ipv6');
forbiddenProbeRanges.addSubnet('ff00::', 8, 'ipv6');

function normalizeIp(address: string): { ip: string; family: 'ipv4' | 'ipv6' } | null {
  const lower = address.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (mapped && isIP(mapped[1]!) === 4) {
    return { ip: mapped[1]!, family: 'ipv4' };
  }
  const family = isIP(lower);
  if (family === 4) return { ip: lower, family: 'ipv4' };
  if (family === 6) return { ip: lower, family: 'ipv6' };
  return null;
}

export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  return family !== 0 && privateRanges.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

export function isLoopbackAddress(address: string): boolean {
  const parsed = normalizeIp(address);
  return Boolean(parsed && loopbackRanges.check(parsed.ip, parsed.family));
}

export function isForbiddenProbeAddress(address: string): boolean {
  const parsed = normalizeIp(address);
  if (!parsed) return true;
  return forbiddenProbeRanges.check(parsed.ip, parsed.family);
}

export function isExplicitLoopbackHost(host: string): boolean {
  const lower = host.toLowerCase();
  return lower === 'localhost' || lower.endsWith('.localhost') || isLoopbackAddress(lower);
}

function buildErrorMessage(state: EntryStatus['state'], httpStatus: number | null, code?: string): string | null {
  if (state === 'http_error') return httpStatus ? `HTTP ${httpStatus} 响应异常` : 'HTTP 响应异常';
  if (state === 'timeout') return '请求超时（5 秒内未收到响应）';
  if (state === 'tls_error') return code ? `TLS 证书或握手异常（${code}）` : 'TLS 证书校验失败';
  if (state === 'unreachable') return code ? `无法连接目标主机（${code}）` : '无法解析地址或建立网络连接';
  return null;
}

function result(
  state: EntryStatus['state'],
  start?: number,
  httpStatus: number | null = null,
  extra?: { certExpiresAt?: number | null; errorMessage?: string | null },
): EntryStatus {
  const checkedAt = Date.now();
  const certExpiresAt = extra?.certExpiresAt ?? null;
  const certDaysRemaining =
    certExpiresAt !== null ? Math.floor((certExpiresAt - checkedAt) / 86_400_000) : null;
  const status: EntryStatus = {
    state,
    httpStatus,
    checkedAt,
    latencyMs: start === undefined ? null : Math.round(performance.now() - start),
  };
  if (certExpiresAt !== null) {
    status.certExpiresAt = certExpiresAt;
    status.certDaysRemaining = certDaysRemaining;
  }
  const errorMessage = extra?.errorMessage ?? buildErrorMessage(state, httpStatus);
  if (errorMessage) {
    status.errorMessage = errorMessage;
  }
  return status;
}

const PROBE_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
const PROBE_USER_AGENT = 'ServiceRouter-HealthCheck/1.0';
// 部分内网业务系统、旧版 Servlet 容器或 SPA 历史路由仅处理 GET，对 HEAD 返回 400/404/405/501。
const HEAD_FALLBACK_STATUSES = new Set([400, 404, 405, 501]);

export function classifyResponse(status: number): EntryStatus['state'] {
  if (status >= 200 && status < 300) return 'reachable';
  if (status >= 300 && status < 400) return 'redirect';
  if (status === 401 || status === 403) return 'auth';
  if (status === 405 || status === 501) return 'unsupported';
  return 'http_error';
}

interface RawProbeResponse {
  statusCode: number;
  certExpiresAt: number | null;
}

function extractPeerCertExpiry(socket: http.IncomingMessage['socket']): number | null {
  try {
    const tlsSock = socket as Partial<TLSSocket>;
    if (typeof tlsSock.getPeerCertificate !== 'function') return null;
    const cert = tlsSock.getPeerCertificate(false);
    if (!cert || !cert.valid_to) return null;
    const parsed = Date.parse(cert.valid_to);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function requestStatusDetailed(
  method: 'HEAD' | 'GET',
  url: URL,
  address: string,
  signal: AbortSignal,
): Promise<RawProbeResponse> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    const request = transport.request(
      {
        hostname: address,
        port: url.port || undefined,
        servername: isIP(host) ? '' : host,
        rejectUnauthorized: true,
        headers: {
          Host: url.host,
          Accept: PROBE_ACCEPT,
          'User-Agent': PROBE_USER_AGENT,
          Connection: 'close',
        },
        method,
        path: url.pathname,
        agent: false,
        signal,
      },
      (response) => {
        const statusCode = response.statusCode ?? 0;
        const certExpiresAt =
          url.protocol === 'https:' ? extractPeerCertExpiry(response.socket) : null;
        response.on('error', () => {});
        finish(() => resolve({ statusCode, certExpiresAt }));
        // 收到状态码、响应头与证书有效期后立即断开连接，不读取或缓存响应体。
        response.destroy();
        request.destroy();
      },
    );
    request.on('error', (err) => finish(() => reject(err)));
    request.end();
  });
}

// 仅连接已校验的地址，保留原始 Host 和 TLS 主机名。忽略查询参数、响应体和重定向目标。
export async function requestHead(url: URL, address: string, signal: AbortSignal): Promise<number> {
  const res = await requestStatusDetailed('HEAD', url, address, signal);
  return res.statusCode;
}

async function probeStatus(
  url: URL,
  address: string,
  signal: AbortSignal,
): Promise<RawProbeResponse> {
  let headRes: RawProbeResponse;
  try {
    headRes = await requestStatusDetailed('HEAD', url, address, signal);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? '';
    // 部分老旧服务或代理在收到 HEAD 时直接重置连接，按相同安全约束降级尝试一次 GET。
    if (signal.aborted || code !== 'ECONNRESET') throw err;
    return requestStatusDetailed('GET', url, address, signal);
  }
  if (!HEAD_FALLBACK_STATUSES.has(headRes.statusCode)) return headRes;
  try {
    const getRes = await requestStatusDetailed('GET', url, address, signal);
    return {
      statusCode: getRes.statusCode,
      certExpiresAt: getRes.certExpiresAt ?? headRes.certExpiresAt,
    };
  } catch (err) {
    if (signal.aborted) throw err;
    return headRes;
  }
}

function isOwnHomepage(url: URL, host: string, config: ServerConfig): boolean {
  // 仅允许当前平台自身的回环首页，其他回环端口、路径和解析到回环的域名仍然拒绝。
  return (
    (host === '127.0.0.1' || host === '::1') &&
    host === config.host &&
    url.protocol === (config.tls.enabled ? 'https:' : 'http:') &&
    Number(url.port || (config.tls.enabled ? 443 : 80)) === config.port &&
    url.pathname === '/'
  );
}

export function isProbeAddressAllowed(
  url: URL,
  host: string,
  address: string,
  config: ServerConfig,
): boolean {
  if (isForbiddenProbeAddress(address)) return false;
  if (isOwnHomepage(url, host, config)) return true;
  if (isPrivateAddress(address)) return true;
  if (!config.allowProbeExternalHosts) return false;
  // 防 DNS 重绑定：解析到回环地址时，仅允许 URL 显式指向 localhost / 127.x / ::1 的已放行入口。
  if (isLoopbackAddress(address)) {
    return isExplicitLoopbackHost(host);
  }
  return true;
}

async function probe(url: URL, host: string, config: ServerConfig): Promise<EntryStatus> {
  const start = performance.now();
  const controller = new AbortController();
  // 覆盖域名解析与连接阶段。超时后即便迟到的 DNS 结果返回，也不会再发起连接。
  const deadline = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
  });
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const address = isIP(host)
      ? host
      : (await Promise.race([lookup(host, { order: 'ipv4first' }), deadline])).address;
    if (!isProbeAddressAllowed(url, host, address, config)) return result('blocked');
    const res = await probeStatus(url, address, controller.signal);
    const state = classifyResponse(res.statusCode);
    return result(state, start, res.statusCode, {
      certExpiresAt: res.certExpiresAt,
      errorMessage: buildErrorMessage(state, res.statusCode),
    });
  } catch (err) {
    if (controller.signal.aborted) return result('timeout', start);
    const code = (err as NodeJS.ErrnoException).code ?? '';
    if (/CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) {
      return result('tls_error', start, null, {
        errorMessage: buildErrorMessage('tls_error', null, code),
      });
    }
    return result('unreachable', start, null, {
      errorMessage: buildErrorMessage('unreachable', null, code),
    });
  } finally {
    clearTimeout(timer);
  }
}

export class EntryStatusChecker {
  private readonly pending = new Map<string, Promise<EntryStatus>>();

  async check(teamId: string, rawUrl: string, config: ServerConfig): Promise<EntryStatus> {
    let target;
    try {
      target = validateEntryUrl(rawUrl, config);
    } catch (error) {
      if (error instanceof AppHttpError) return result('blocked');
      throw error;
    }
    const url = new URL(target.url);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (/(^|\.)(example|invalid)\.?$/i.test(host)) return result('example');
    url.search = '';
    url.hash = '';
    const key = teamId + ':' + url.href;
    const existing = this.pending.get(key);
    if (existing) return existing;
    if (this.pending.size >= 8) {
      throw new AppHttpError(429, 'PROBE_BUSY', '检测繁忙，请稍后重试');
    }
    const task = probe(url, host, config).finally(() => this.pending.delete(key));
    this.pending.set(key, task);
    return task;
  }
}
