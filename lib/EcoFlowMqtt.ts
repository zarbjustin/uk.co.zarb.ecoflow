'use strict';

import mqtt, { MqttClient } from 'mqtt';
import { EcoFlowClient } from './EcoFlowClient';
import { createTopicTransport } from './mqttTopicTransport';

// Developer TLS brokers are a separate boundary from the app-account WSS service.
const BROKERS = new Set(['mqtt.ecoflow.com', 'mqtt-e.ecoflow.com']);
let nextConnectionEpoch = 0;

type Route = 'quota' | 'status';
type Subscription = {
  state: 'waiting' | 'pending' | 'active' | 'rejected' | 'timed_out' | 'denied' | 'exhausted';
  timer?: NodeJS.Timeout;
  failures: number;
  lastReceipt?: number;
};
const ACK_TIMEOUT_MS = 10000;
const MAX_RETRY_MS = 300000;

export interface MqttDelivery {
  receivedAt: number;
  retained: boolean;
  duplicate: boolean;
  connectionEpoch?: number;
  isCurrent?: () => boolean;
}

export type QuotaHandler = (quota: Record<string, any>, delivery?: MqttDelivery) => void;
export type StatusHandler = (online: boolean) => void;

export interface EcoFlowMqttOptions {
  accessKey: string;
  secretKey: string;
  host?: string;
  log?: (...args: any[]) => void;
}

/**
 * Shared MQTT connection to EcoFlow's broker. A single connection is used for
 * the whole account (EcoFlow does not allow parallel sessions). Devices
 * register their SN to receive realtime quota + online/offline updates.
 */
export class EcoFlowMqtt {
  private client: MqttClient | null = null;
  private transport: ReturnType<typeof createTopicTransport> | null = null;
  private readonly subscriptions = new Map<string, Subscription>();
  private account = '';
  private connecting: Promise<void> | null = null;
  private ended = false;
  private readonly lifetime = new AbortController();
  private reconnectTimer: NodeJS.Timeout | null = null;
  private backoffMs = 0;
  // Multiple devices may share one SN (e.g. the STREAM system device, the main
  // unit sub-device and the Smart Meter all read the main SN), so each SN keeps
  // a set of handlers rather than a single one.
  private readonly quotaHandlers = new Map<string, Set<QuotaHandler>>();
  private readonly statusHandlers = new Map<string, Set<StatusHandler>>();
  private readonly log: (...args: any[]) => void;

  constructor(private opts: EcoFlowMqttOptions) {
    this.log = opts.log || (() => {});
  }

  /** Include status-only listeners when deciding whether a shared connection is idle. */
  get hasSubscribers(): boolean {
    return this.quotaHandlers.size > 0 || this.statusHandlers.size > 0;
  }

  get recovering(): boolean {
    return !this.ended && this.reconnectTimer !== null;
  }

  /** Update options for explicit reconnects. App settings changes retire the registry. */
  updateOptions(opts: EcoFlowMqttOptions): void {
    this.opts = opts;
  }

  async connect(): Promise<void> {
    if (this.ended) throw new Error('MQTT ended');
    if (this.client) return; // already connected / establishing
    if (this.connecting) {
      await this.connecting;
      return;
    }
    this.connecting = this.establish();
    try {
      await this.connecting;
    } catch (e) {
      // Establishing failed (e.g. bad cert fetch) — schedule a retry and rethrow
      // so the caller can fall back to polling for now.
      this.scheduleReconnect();
      throw e;
    } finally {
      this.connecting = null;
    }
  }

  /** Renew the broker session after any in-flight handshake has settled. */
  async reconnect(): Promise<void> {
    if (this.connecting) {
      try {
        await this.connecting;
      } catch { /* ignore */ }
    }
    this.clearSubscriptions();
    if (this.client) {
      this.client.removeAllListeners('close');
      this.client.removeAllListeners('offline');
      this.client.removeAllListeners('message');
      try {
        this.client.end(true);
      } catch { /* ignore */ }
      this.client = null;
    }
    this.backoffMs = 0;
    await this.connect();
  }

  /**
   * Open a session with a FRESH certificate. We manage reconnection ourselves
   * (mqtt.js auto-reconnect is disabled) so an expired certificate is replaced
   * with a new one on every attempt instead of looping forever on a stale one.
   */
  private async establish(): Promise<void> {
    const api = new EcoFlowClient(this.opts);
    const cert = await api.getCertification(this.lifetime.signal);
    // If we were torn down while fetching the certificate, do not open a session —
    // otherwise a live client (and its listeners) would survive end()/onUninit.
    if (this.ended) throw new Error('MQTT ended during connect');
    if (cert?.protocol !== 'mqtts' || !BROKERS.has(cert.url)
      || (cert.port !== '8883' && cert.port !== 8883)
      || typeof cert.certificateAccount !== 'string' || cert.certificateAccount.length > 256
      || !/^[^\s/+#\p{Cc}]+$/u.test(cert.certificateAccount)
      || typeof cert.certificatePassword !== 'string' || !cert.certificatePassword.trim()
      || cert.certificatePassword.length > 4096 || /[\r\n\0]/.test(cert.certificatePassword)) {
      throw new Error('Invalid developer MQTT certification');
    }
    this.account = cert.certificateAccount;
    const url = `mqtts://${cert.url}:8883`;
    const transport = createTopicTransport();
    const client = mqtt.connect(url, {
      rejectUnauthorized: true,
      messageIdProvider: transport.provider,
      resubscribe: false, // Each connection owns its topic attempts and acknowledgements.
      username: cert.certificateAccount,
      password: cert.certificatePassword,
      clientId: `homey_${cert.certificateAccount}_${Date.now()}`,
      reconnectPeriod: 0, // we reconnect manually to refresh the certificate
      protocolVersion: 5,
      clean: true,
    });
    this.client = client;
    this.transport = transport;
    transport.bind(client);
    const connectionEpoch = ++nextConnectionEpoch;
    const isCurrent = () => !this.ended && this.client === client && client.connected;
    client.on('message', (topic, payload, packet) => {
      // A matching serial alone cannot identify the active account or route.
      if (isCurrent() && this.subscriptions.has(topic)) {
        this.onMessage(topic, payload, packet && {
          receivedAt: Date.now(), retained: packet.retain, duplicate: packet.dup, connectionEpoch, isCurrent,
        });
      }
    });
    client.on('close', () => {
      if (this.client === client) this.onDisconnect('close');
    });
    client.on('offline', () => {
      if (this.client === client) this.onDisconnect('offline');
    });
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      client.once('connect', () => {
        if (settled || this.ended || this.client !== client) {
          reject(new Error('MQTT connection superseded'));
          return;
        }
        settled = true;
        this.backoffMs = 0;
        if (this.reconnectTimer) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }
        this.log('connected');
        for (const sn of new Set([...this.quotaHandlers.keys(), ...this.statusHandlers.keys()])) this.subscribeTopics(sn);
        resolve();
      });
      const interrupted = () => {
        if (!settled) reject(new Error('MQTT connection closed before it was ready'));
      };
      client.once('close', interrupted);
      client.once('offline', interrupted);
      client.on('error', () => {
        this.log('broker error');
        if (!settled) reject(new Error('Developer MQTT connection failed'));
      });
    }).catch((e) => {
      if (this.client === client) {
        this.clearSubscriptions();
        this.client = null;
      }
      client.removeAllListeners('close');
      client.removeAllListeners('offline');
      client.removeAllListeners('message');
      client.end(true);
      throw e;
    });
  }

  private onDisconnect(reason: string): void {
    if (this.ended) return;
    this.log('disconnected', reason);
    this.clearSubscriptions();
    if (this.client) {
      this.client.removeAllListeners('close');
      this.client.removeAllListeners('offline');
      this.client.removeAllListeners('message');
      try {
        this.client.end(true);
      } catch { /* ignore */ }
      this.client = null;
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.ended || this.reconnectTimer || this.client) return;
    // Exponential backoff (5s → 5min) with jitter.
    this.backoffMs = Math.min(Math.max(this.backoffMs * 2, 5000), 5 * 60 * 1000);
    const delay = this.backoffMs + Math.floor(Math.random() * 1000);
    // Managed timer: cleared in end(). The lib has no Homey handle, so use global.
    // eslint-disable-next-line homey-app/global-timers
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.ended) return;
      this.connect().catch(() => {
        this.log('reconnect failed');
        this.scheduleReconnect();
      });
    }, delay);
  }

  subscribe(sn: string, onQuota: QuotaHandler, onStatus?: StatusHandler): void {
    const alreadySubscribed = this.quotaHandlers.has(sn) || this.statusHandlers.has(sn);
    let qh = this.quotaHandlers.get(sn);
    if (!qh) {
      qh = new Set();
      this.quotaHandlers.set(sn, qh);
    }
    qh.add(onQuota);
    if (onStatus) {
      let sh = this.statusHandlers.get(sn);
      if (!sh) {
        sh = new Set();
        this.statusHandlers.set(sn, sh);
      }
      sh.add(onStatus);
    }
    if (!alreadySubscribed) this.subscribeTopics(sn);
  }

  /**
   * Remove handlers for an SN. When specific handlers are passed only those are
   * removed; the broker topics are only unsubscribed once no handlers remain.
   */
  unsubscribe(sn: string, onQuota?: QuotaHandler, onStatus?: StatusHandler): void {
    const qh = this.quotaHandlers.get(sn);
    if (qh) {
      if (onQuota) qh.delete(onQuota);
      else qh.clear();
      if (qh.size === 0) this.quotaHandlers.delete(sn);
    }
    const sh = this.statusHandlers.get(sn);
    if (sh) {
      if (onStatus) sh.delete(onStatus);
      else if (!onQuota) sh.clear();
      if (sh.size === 0) this.statusHandlers.delete(sn);
    }
    if (!this.quotaHandlers.has(sn) && !this.statusHandlers.has(sn) && this.client) {
      for (const kind of ['quota', 'status'] as const) {
        const topic = this.topic(sn, kind);
        if (this.subscriptions.has(topic)) {
          this.removeSubscription(topic);
          this.transport?.unsubscribe(topic);
        }
      }
    }
  }

  private topic(sn: string, kind: 'quota' | 'status' | 'set'): string {
    return `/open/${this.account}/${sn}/${kind}`;
  }

  private removeSubscription(topic: string): void {
    const item = this.subscriptions.get(topic);
    if (item?.timer) clearTimeout(item.timer);
    this.subscriptions.delete(topic);
    this.transport?.release(topic);
  }

  private clearSubscriptions(): void {
    for (const topic of this.subscriptions.keys()) this.removeSubscription(topic);
    this.transport?.detach();
    this.transport = null;
  }

  private subscribeTopics(sn: string): void {
    if (!this.client?.connected || this.ended) return;
    for (const kind of ['quota', 'status'] as const) {
      const topic = this.topic(sn, kind);
      if (!this.subscriptions.has(topic)) this.subscribeTopic(topic, kind, 0);
    }
  }

  private subscribeTopic(topic: string, kind: Route, failures: number, waitMs = 100): void {
    const { transport, client } = this;
    if (!transport || !client?.connected || this.ended) return;
    const item: Subscription = {
      state: 'waiting', failures, lastReceipt: this.subscriptions.get(topic)?.lastReceipt,
    };
    this.subscriptions.set(topic, item);
    const current = () => this.client === client && !this.ended && this.subscriptions.get(topic) === item;
    const schedule = (delay: number, action: () => void) => {
      if (item.timer) clearTimeout(item.timer);
      // eslint-disable-next-line homey-app/global-timers -- cancelled on acknowledgement, detach, disconnect and shutdown.
      item.timer = setTimeout(() => {
        if (current()) action();
      }, delay);
    };
    if (!transport.ready()) {
      schedule(waitMs, () => this.subscribeTopic(topic, kind, failures, Math.min(waitMs * 2, 5000)));
      return;
    }
    const owner = transport.owner(topic);
    if (!owner) {
      item.state = 'exhausted';
      this.log('subscription', kind, item.state);
      return;
    }
    const fail = (reason: 'timed_out' | 'rejected' | 'denied') => {
      if (!current() || item.state !== 'pending') return;
      item.state = reason;
      item.failures = Math.min(failures + 1, 65535);
      this.log('subscription', kind, reason);
      // Retry a transient refusal once. Repeated explicit permission failures
      // wait for a new connection or a new subscription owner.
      if (reason === 'denied' && failures > 0) {
        clearTimeout(item.timer);
        item.timer = undefined;
        return;
      }
      const delay = Math.min(5000 * 2 ** Math.min(failures, 6), MAX_RETRY_MS);
      schedule(delay, () => this.subscribeTopic(topic, kind, item.failures));
    };
    item.state = 'pending';
    schedule(ACK_TIMEOUT_MS, () => fail('timed_out'));
    try {
      transport.subscribe(topic, owner, (error, granted, ack) => {
        if (!current() || item.state !== 'pending') return;
        const code = ack?.granted?.[0] ?? granted?.[0]?.qos;
        if (Number(code) === 0x87) {
          fail('denied');
          return;
        }
        if (error || granted?.length !== 1 || granted[0]?.topic !== topic || granted[0].qos !== 0
          || (ack && (ack.granted?.length !== 1 || code !== 0))) {
          fail('rejected');
          return;
        }
        clearTimeout(item.timer);
        item.timer = undefined;
        item.state = 'active';
      });
    } catch {
      fail('rejected');
    }
  }

  getDeliveryDiagnostics(sn: string) {
    const describe = (kind: Route) => {
      const route = this.subscriptions.get(this.topic(sn, kind));
      if (!route) return null;
      const age = route.lastReceipt === undefined ? null : Date.now() - route.lastReceipt;
      return {
        state: route.state, failures: route.failures, receiptAgeSec: age !== null && age >= 0 ? Math.floor(age / 1000) : null,
      };
    };
    return { connected: this.client?.connected === true, quota: describe('quota'), status: describe('status') };
  }

  private onMessage(topic: string, payload: Buffer, delivery?: MqttDelivery): void {
    let data: any;
    try {
      data = JSON.parse(payload.toString('utf8'));
    } catch {
      return;
    }
    const parts = topic.split('/'); // ['', 'open', account, sn, kind]
    const sn = parts[3];
    const kind = parts[4];
    const status = data?.params?.status ?? data?.status;
    // A partial status frame has no bearing on availability. In particular,
    // never manufacture an offline transition from a missing field.
    if (kind === 'status' && status == null) return;
    const route = this.subscriptions.get(topic);
    if (route && delivery?.isCurrent?.() && !delivery.retained && !delivery.duplicate) {
      route.lastReceipt = delivery.receivedAt;
    }
    if (kind === 'quota') {
      const quota = this.extractQuota(data);
      this.quotaHandlers.get(sn)?.forEach((h) => {
        try {
          h(quota, delivery);
        } catch {
          this.log('quota handler failed');
        }
      });
    } else if (kind === 'status') {
      const online = status === 1;
      this.statusHandlers.get(sn)?.forEach((h) => {
        try {
          h(online);
        } catch {
          this.log('status handler failed');
        }
      });
    }
  }

  /** STREAM reports a flat object; PowerStream wraps fields under `param`. */
  private extractQuota(data: any): Record<string, any> {
    if (data && typeof data === 'object') {
      if (data.param && typeof data.param === 'object') return data.param;
      if (data.params && typeof data.params === 'object') return data.params;
      if (data.data && typeof data.data === 'object') return data.data;
    }
    return data;
  }

  async end(): Promise<void> {
    this.ended = true;
    this.lifetime.abort();
    this.quotaHandlers.clear();
    this.statusHandlers.clear();
    this.account = '';
    this.clearSubscriptions();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    // Close an unauthenticated socket during revocation instead of waiting
    // for the broker handshake. Its interrupt listener rejects the connect.
    if (this.connecting && this.client && !this.client.connected) this.client.end(true);
    // Wait for the aborted certificate fetch or handshake to settle.
    if (this.connecting) {
      try {
        await this.connecting;
      } catch { /* ignore */ }
    }
    if (this.client) {
      this.client.removeAllListeners('message');
      await new Promise<void>((res) => {
        this.client!.end(false, {}, () => res());
      });
    }
    this.client = null;
  }
}
