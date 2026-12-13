import type { MqttClient } from 'mqtt';

type TopicOwner = {
  id: number;
  options: Readonly<{ qos: 0; nl: false; rap: false; rh: 0 }>;
  record?: unknown;
  mapping?: string[];
};
type WireCall = {
  id: number; topic: string; command: 'subscribe' | 'unsubscribe';
  allocated: boolean; sent: boolean; record?: unknown; mapping?: string[];
};
type NativeSubscriptionState = {
  _storeProcessing: boolean;
  _storeProcessingQueue: unknown[];
  outgoing: Record<number, unknown>;
  messageIdToTopic: Record<number, string[]>;
  stream: { writableLength: number; writableNeedDrain: boolean; destroyed: boolean; writableEnded: boolean };
};

/**
 * Locked MQTT.js 5.15.1 adapter, not a version-independent bookkeeping API.
 * One immutable intent keeps its ID through every settlement; detach retires it.
 * MQTT 5 same-ID SUBSCRIBE interoperability remains a broker qualification gate:
 * a matching ACK can settle this intent, never prove latest-wire authorization.
 */
export function createTopicTransport() {
  // 0 free, 1 ordinary native allocation, 2 owner/reserved, 3 retired.
  const ids = new Uint8Array(65536);
  const owners = new Map<string, TopicOwner>();
  let cursor = 0; let last: number | null = null;
  let selected: WireCall | null = null;
  let client: MqttClient | null = null;
  let native = false;
  let detachListeners = () => {};
  const bookkeeping = () => client as unknown as NativeSubscriptionState;
  const validId = (id: number) => Number.isInteger(id) && id > 0 && id < ids.length;
  const provider = {
    allocate(): number | null {
      if (selected && !selected.allocated) {
        selected.allocated = true; last = selected.id; return last;
      }
      for (let n = 0; n < 65535; n++) {
        cursor = (cursor % 65535) + 1;
        if (ids[cursor] === 0 && (!native || (!bookkeeping().outgoing?.[cursor] && !bookkeeping().messageIdToTopic?.[cursor]))) {
          ids[cursor] = 1; last = cursor; return cursor;
        }
      }
      return null;
    },
    getLastAllocated: () => last,
    register(id: number): boolean {
      if (!validId(id) || ids[id] !== 0) return false;
      ids[id] = 1; return true;
    },
    deallocate(id: number): void {
      if (validId(id) && ids[id] === 1) ids[id] = 0;
    },
    // Native _onConnect calls clear(). Only a new clean client creates a new
    // ledger; a lifecycle callback must never erase owner/retirement fences.
    clear() {},
  };
  const ready = () => {
    if (!client?.connected || client.disconnecting) return false;
    // Legacy injected test clients do not have a native allocator/store.
    if (!native) return true;
    const state = bookkeeping();
    return (client.constructor as typeof MqttClient).VERSION === '5.15.1' && client.messageIdProvider === provider
      && state._storeProcessing === false && Array.isArray(state._storeProcessingQueue) && state._storeProcessingQueue.length === 0
      && state.stream?.writableLength === 0 && state.stream.writableNeedDrain === false
      && state.stream.destroyed === false && state.stream.writableEnded === false;
  };
  const cancel = (id: number, record?: unknown, mapping?: string[]) => {
    if (!native || !client) return;
    const state = bookkeeping();
    if (mapping && state.messageIdToTopic[id] === mapping) delete state.messageIdToTopic[id];
    if (record && state.outgoing[id] === record) client.removeOutgoingMessage(id);
  };
  const packetsend = (packet: any) => {
    if (!selected || packet.cmd !== selected.command || packet.messageId !== selected.id) return;
    const route = packet.cmd === 'subscribe' ? packet.subscriptions?.[0]?.topic : packet.unsubscriptions?.[0];
    if (route !== selected.topic) return;
    selected.sent = true;
    if (!native) return;
    selected.record = bookkeeping().outgoing[selected.id];
    selected.mapping = bookkeeping().messageIdToTopic[selected.id];
    const owner = owners.get(selected.topic);
    if (packet.cmd === 'subscribe' && owner?.id === selected.id) {
      owner.record = selected.record; owner.mapping = selected.mapping;
    }
  };
  const invoke = (call: WireCall, send: () => void) => {
    const previous = selected;
    selected = call;
    try {
      send();
      // packetsend precedes serialization; it is NOT write/delivery completion.
      if (native && (!call.allocated || !call.sent)) throw new Error('Subscription was not synchronously allocated');
    } finally {
      selected = previous;
    }
  };
  return {
    provider,
    owners,
    bind(c: MqttClient) {
      client = c;
      native = Boolean(c.messageIdProvider || (c.constructor as typeof MqttClient).VERSION);
      c.on('packetsend', packetsend);
    },
    onDetach(callback: () => void) {
      detachListeners = callback;
    },
    detach() {
      detachListeners(); client?.removeListener('packetsend', packetsend);
    },
    ready,
    owner(topic: string): TopicOwner | undefined {
      const existing = owners.get(topic);
      if (existing) return existing;
      const id = provider.allocate();
      if (id === null) return undefined;
      ids[id] = 2;
      const owner: TopicOwner = {
        id,
        options: Object.freeze({
          qos: 0, nl: false, rap: false, rh: 0,
        }),
      };
      owners.set(topic, owner); return owner;
    },
    subscribe(topic: string, owner: TopicOwner, callback: Parameters<MqttClient['subscribe']>[2]) {
      const call: WireCall = {
        id: owner.id, topic, command: 'subscribe', allocated: false, sent: false,
      };
      try {
        invoke(call, () => {
          client!.subscribe(topic, owner.options, callback);
        });
      } finally {
        if (native && call.allocated) {
          owner.record = call.record ?? bookkeeping().outgoing[owner.id];
          owner.mapping = call.mapping ?? bookkeeping().messageIdToTopic[owner.id];
          if (owners.get(topic) !== owner) cancel(owner.id, owner.record, owner.mapping);
        }
      }
    },
    release(topic: string) {
      const owner = owners.get(topic);
      if (!owner) return;
      owners.delete(topic); ids[owner.id] = 3;
      // Tombstone and delete mapping before cancellation can allocate/reenter.
      cancel(owner.id, owner.record, owner.mapping);
    },
    unsubscribe(topic: string) {
      if (!ready()) return;
      const id = provider.allocate();
      if (id === null) return;
      ids[id] = 2;
      const call: WireCall = {
        id, topic, command: 'unsubscribe', allocated: false, sent: false,
      };
      try {
        invoke(call, () => {
          client!.unsubscribe(topic, {}, () => {});
        });
      } finally {
        ids[id] = 3;
        cancel(id, call.record, call.mapping);
      }
    },
  };
}
