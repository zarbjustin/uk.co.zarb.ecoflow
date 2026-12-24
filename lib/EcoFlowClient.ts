'use strict';

import https from 'https';
import crypto from 'crypto';
import { URL } from 'url';
import { apiStatus } from './apiStatus';
import { authHeaders } from './sign';
import { normalizeApiHost } from './apiHost';
import { withRetry } from './retry';
import {
  AppCertification, EcoFlowDevice, HistoryPoint, Quota,
} from './types';

export interface EcoFlowClientOptions {
  accessKey: string;
  secretKey: string;
  /** Defaults to https://api.ecoflow.com (EU developers may use https://api-e.ecoflow.com). */
  host?: string;
  /** Optional logger, e.g. the Homey device/driver log. */
  log?: (...args: any[]) => void;
}

export interface EcoFlowControlRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface EcoFlowControlEnvelope {
  code: '0';
  data?: unknown;
}

export class EcoFlowApiError extends Error {
  public code: string;
  constructor(code: string, message: string) {
    super(`EcoFlow API ${code}: ${message}`);
    this.code = code;
    this.name = 'EcoFlowApiError';
  }
}

/**
 * Minimal, dependency-free EcoFlow IoT Open Platform REST client.
 * Handles HMAC-SHA256 request signing and the documented endpoints.
 */
export class EcoFlowClient {
  private static readonly MAX_CACHE_ENTRIES = 256;
  private static readonly responseCache = new Map<string, { expires: number; value: any }>();
  private static readonly inFlight = new Map<string, Promise<any>>();
  private readonly accessKey: string;
  private readonly secretKey: string;
  private readonly host: string;
  private readonly log: (...args: any[]) => void;
  private readonly cacheIdentity: string;

  constructor(opts: EcoFlowClientOptions) {
    if (!opts.accessKey || !opts.secretKey) throw new Error('accessKey and secretKey are required');
    this.accessKey = opts.accessKey;
    this.secretKey = opts.secretKey;
    this.host = normalizeApiHost(opts.host);
    this.log = opts.log || (() => {});
    const secretFingerprint = crypto.createHmac('sha256', this.secretKey).update('ecoflow-cache').digest('hex');
    this.cacheIdentity = `${this.host}:${this.accessKey}:${secretFingerprint}`;
  }

  // ----- Public endpoints --------------------------------------------------

  /** GET /iot-open/sign/device/list — devices bound to the account. */
  async getDeviceList(options: { fresh?: boolean } = {}): Promise<EcoFlowDevice[]> {
    const load = () => this.request('GET', '/iot-open/sign/device/list');
    const data = options.fresh ? await load() : await this.cachedRequest('device-list', 30000, load);
    if (!Array.isArray(data)) throw new Error('EcoFlow API: invalid device-list response.');
    return data as EcoFlowDevice[];
  }

  /**
   * GET /iot-open/sign/device/system/main/sn — resolve the MAIN device SN of a
   * multi-device STREAM/BKW system. Most STREAM commands target the main SN.
   */
  async getMainSn(anySn: string, options: { fresh?: boolean; signal?: AbortSignal } = {}): Promise<string> {
    const load = () => this.request('GET', '/iot-open/sign/device/system/main/sn', { query: { sn: anySn }, signal: options.signal });
    const data = options.fresh || options.signal ? await load() : await this.cachedRequest(`main-sn:${anySn}`, 5 * 60 * 1000, load);
    if (!data || typeof data.sn !== 'string' || !data.sn.trim()) {
      throw new Error('EcoFlow API: main device identity unavailable.');
    }
    return data.sn;
  }

  /** GET /iot-open/sign/device/quota/all — all current quota fields (flat map). */
  async getQuotaAll(sn: string, options: { fresh?: boolean; signal?: AbortSignal } = {}): Promise<Quota> {
    const load = () => this.request('GET', '/iot-open/sign/device/quota/all', { query: { sn }, signal: options.signal });
    // Control readback must not share a cached or pre-command in-flight poll.
    const data = options.fresh || options.signal ? await load() : await this.cachedRequest(`quota:${sn}`, 1500, load);
    return (data as Quota) || {};
  }

  /** POST /iot-open/sign/device/quota — read specific quota fields. */
  async getQuota(sn: string, quotas: string[]): Promise<Quota> {
    const data = await this.request('POST', '/iot-open/sign/device/quota', { body: { sn, params: { quotas } } });
    return (data as Quota) || {};
  }

  /**
   * PUT /iot-open/sign/device/quota — set a command.
   * Pass the full payload (e.g. the STREAM cmdFunc-254 envelope or a
   * { sn, cmdCode, params } object for PowerStream).
   */
  async setQuota(payload: Record<string, any>): Promise<Quota> {
    return (await this.request('PUT', '/iot-open/sign/device/quota', { body: payload })) as Quota;
  }

  /** Control-only response evidence: one attempt, exact status, no cache or invented envelope. */
  async setQuotaEnvelope(
    payload: Record<string, any>, options: EcoFlowControlRequestOptions = {},
  ): Promise<EcoFlowControlEnvelope> {
    return this.requestOnce('PUT', '/iot-open/sign/device/quota', {
      body: payload, signal: options.signal, timeoutMs: options.timeoutMs ?? 10000, preserveEnvelope: true,
    });
  }

  async getQuotaEnvelope(
    sn: string, quotas: string[], options: EcoFlowControlRequestOptions = {},
  ): Promise<EcoFlowControlEnvelope> {
    return this.requestOnce('POST', '/iot-open/sign/device/quota', {
      body: { sn, params: { quotas } },
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? 10000,
      preserveEnvelope: true,
    });
  }

  async getMainSnEnvelope(
    sn: string, options: EcoFlowControlRequestOptions = {},
  ): Promise<EcoFlowControlEnvelope> {
    return this.requestOnce('GET', '/iot-open/sign/device/system/main/sn', {
      query: { sn }, signal: options.signal, timeoutMs: options.timeoutMs ?? 10000, preserveEnvelope: true,
    });
  }

  /** GET /iot-open/sign/certification — MQTT broker credentials. */
  async getCertification(signal?: AbortSignal): Promise<AppCertification> {
    return (await this.request('GET', '/iot-open/sign/certification', { signal })) as AppCertification;
  }

  /** POST /iot-open/sign/device/quota/data — historical metric query (STREAM). */
  async getHistory(sn: string, code: string, beginTime: string, endTime: string): Promise<HistoryPoint[]> {
    const data = await this.request('POST', '/iot-open/sign/device/quota/data', {
      body: { sn, params: { beginTime, endTime, code } },
    });
    // The history endpoint nests its payload under data.data.
    if (data && !Array.isArray(data) && data.code !== undefined && apiStatus(data.code) !== '0') {
      throw new EcoFlowApiError(apiStatus(data.code), 'History query failed');
    }
    const inner = data && (data.data as HistoryPoint[] | undefined);
    if (Array.isArray(inner)) return inner;
    if (Array.isArray(data)) return data;
    throw new Error('EcoFlow API: invalid history response.');
  }

  // ----- Transport ---------------------------------------------------------

  private async cachedRequest<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
    const fullKey = `${this.cacheIdentity}:${key}`;
    const cached = EcoFlowClient.responseCache.get(fullKey);
    if (cached && cached.expires > Date.now()) return cached.value as T;
    const existing = EcoFlowClient.inFlight.get(fullKey);
    if (existing) return existing as Promise<T>;
    const request = load().then((value) => {
      // Shared cache must not retain every retired account/serial indefinitely.
      const now = Date.now();
      for (const [entryKey, entry] of EcoFlowClient.responseCache) {
        if (entry.expires <= now) EcoFlowClient.responseCache.delete(entryKey);
      }
      EcoFlowClient.responseCache.delete(fullKey);
      while (EcoFlowClient.responseCache.size >= EcoFlowClient.MAX_CACHE_ENTRIES) {
        const oldest = EcoFlowClient.responseCache.keys().next().value;
        if (oldest === undefined) break;
        EcoFlowClient.responseCache.delete(oldest);
      }
      EcoFlowClient.responseCache.set(fullKey, { expires: Date.now() + ttlMs, value });
      return value;
    }).finally(() => EcoFlowClient.inFlight.delete(fullKey));
    EcoFlowClient.inFlight.set(fullKey, request);
    return request;
  }

  /**
   * Perform a signed request. Idempotent GETs are retried a couple of times on
   * transient network/timeout/parse errors (genuine API rejections carry a code
   * and are never retried) so one-shot flow actions don't fail on a blip.
   */
  private async request(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    opts: { query?: Record<string, any>; body?: Record<string, any>; signal?: AbortSignal } = {},
  ): Promise<any> {
    return withRetry(() => this.requestOnce(method, path, opts), {
      // Only idempotent GETs are retried; real API rejections carry a code.
      attempts: method === 'GET' ? 3 : 1,
      isRetryable: (e) => !opts.signal?.aborted && !(e instanceof EcoFlowApiError),
      delayMs: (attempt) => 300 * attempt + Math.floor(Math.random() * 200),
    });
  }

  private requestOnce(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    opts: { query?: Record<string, any>; body?: Record<string, any>; signal?: AbortSignal;
      timeoutMs?: number; preserveEnvelope?: boolean } = {},
  ): Promise<any> {
    const timeoutMs = opts.timeoutMs ?? 15000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15000) {
      return Promise.reject(new Error('EcoFlow API: invalid request deadline.'));
    }
    const isJson = method === 'POST' || method === 'PUT';
    // Per the signing rule: JSON body => sign the body; otherwise sign the query.
    const signParams = isJson ? opts.body || {} : opts.query || {};
    const headers: Record<string, string> = authHeaders(signParams, this.accessKey, this.secretKey);

    const url = new URL(this.host + path);
    if (!isJson && opts.query) {
      for (const [k, v] of Object.entries(opts.query)) url.searchParams.append(k, String(v));
    }

    let payload: string | undefined;
    if (isJson && opts.body) {
      payload = JSON.stringify(opts.body);
      headers['Content-Type'] = 'application/json;charset=UTF-8';
      headers['Content-Length'] = String(Buffer.byteLength(payload));
    }

    return new Promise((resolvePromise, rejectPromise) => {
      let deadline: NodeJS.Timeout | null = null;
      let settled = false;
      let abort: (() => void) | null = null;
      const finish = (error: unknown, value?: any) => {
        if (settled) return;
        settled = true;
        // eslint-disable-next-line homey-app/global-timers -- REST client also runs outside Homey.
        if (deadline) clearTimeout(deadline);
        if (abort) opts.signal?.removeEventListener('abort', abort);
        if (error) rejectPromise(error);
        else resolvePromise(value);
      };
      const reject = (error: unknown) => finish(error);
      const resolve = (value: any) => finish(null, value);
      if (opts.signal?.aborted) {
        reject(new Error('EcoFlow API: request cancelled.'));
        return;
      }
      const req = https.request(
        {
          method,
          hostname: url.hostname,
          path: url.pathname + url.search,
          port: url.port || 443,
          headers,
          timeout: timeoutMs,
        },
        (res) => {
          if (settled) {
            res.destroy();
            return;
          }
          const chunks: Buffer[] = [];
          let bytes = 0;
          const interrupted = () => reject(new Error('EcoFlow API: response interrupted.'));
          res.on('error', interrupted);
          res.once('close', interrupted);
          res.on('aborted', interrupted);
          res.on('data', (c) => {
            if (settled) return;
            const chunk = Buffer.isBuffer(c) ? c : Buffer.from(c);
            bytes += chunk.length;
            if (bytes > 4 * 1024 * 1024) {
              const error = new Error('EcoFlow API: response exceeded size limit.');
              reject(error);
              req.destroy(error);
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            if (settled) return;
            if (res.complete === false || !res.statusCode) {
              interrupted(); return;
            }
            if (res.statusCode < 200 || res.statusCode >= 300) {
              reject(new EcoFlowApiError(String(res.statusCode), 'HTTP request failed'));
              return;
            }
            const text = Buffer.concat(chunks).toString('utf8');
            let json: any;
            try {
              json = text ? JSON.parse(text) : {};
            } catch {
              reject(new Error(`EcoFlow API: invalid JSON (HTTP ${res.statusCode}).`));
              return;
            }
            if (!json || typeof json !== 'object' || Array.isArray(json)) {
              reject(new Error('EcoFlow API: invalid response envelope.'));
              return;
            }
            const code = apiStatus(json.code);
            if (opts.preserveEnvelope && json.code !== '0') {
              const safeCode = typeof json.code === 'string' && /^[0-9]{1,8}$/.test(json.code)
                ? json.code : 'INVALID_CONTROL_STATUS';
              reject(new EcoFlowApiError(safeCode, 'Control request failed'));
              return;
            }
            if (code !== '0') {
              reject(new EcoFlowApiError(code, 'Request failed'));
              return;
            }
            resolve(opts.preserveEnvelope ? json : json.data);
          });
        },
      );
      req.on('timeout', () => {
        const error = new Error('EcoFlow API: request timed out');
        reject(error);
        req.destroy(error);
      });
      req.on('error', () => reject(new Error('EcoFlow API: request interrupted.')));
      // Wall-clock deadline also bounds DNS/connect stalls and trickling responses.
      // eslint-disable-next-line homey-app/global-timers -- REST client also runs outside Homey.
      deadline = setTimeout(() => {
        const error = new Error('EcoFlow API: request deadline exceeded.');
        reject(error);
        req.destroy(error);
      }, timeoutMs);
      abort = () => {
        const error = new Error('EcoFlow API: request cancelled.');
        reject(error);
        req.destroy(error);
      };
      opts.signal?.addEventListener('abort', abort, { once: true });
      if (opts.signal?.aborted) abort();
      else {
        try {
          if (payload) req.write(payload);
          req.end();
        } catch {
          reject(new Error('EcoFlow API: request interrupted.'));
          req.destroy();
        }
      }
    });
  }
}
