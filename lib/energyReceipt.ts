import type { QuotaSampleContext } from './BaseEcoFlowDevice';

/**
 * One instance per physical meter or inverter. The MQTT callback time precedes
 * Homey's work queue. A later application time cannot make a packet fresh.
 */
export class EnergyReceipt {
  private epoch?: number;

  // Check before a callback can displace REST. Commit the epoch only in the
  // serial apply path, after any preceding work has finished.
  accepts(delivery: QuotaSampleContext['mqttDelivery'], now: number): boolean {
    if (!delivery) return true;
    const epoch = delivery.connectionEpoch;
    return delivery.retained === false && delivery.duplicate === false
      && Number.isSafeInteger(delivery.receivedAt) && delivery.receivedAt > 0 && delivery.receivedAt <= now
      && delivery.isCurrent?.() !== false
      && (epoch === undefined || (Number.isSafeInteger(epoch) && epoch > 0 && (this.epoch === undefined || epoch >= this.epoch)));
  }

  admit(context: QuotaSampleContext, now: number) {
    const delivery = context.mqttDelivery;
    if (!delivery) return context;
    if (context.source !== 'mqtt' || delivery.receivedAt > context.receivedAt || !this.accepts(delivery, now)) return null;
    const epoch = delivery.connectionEpoch;
    const changed = epoch !== undefined && this.epoch !== epoch;
    if (changed) this.epoch = epoch;
    return { ...context, receivedAt: delivery.receivedAt, accountingDiscontinuity: changed || context.accountingDiscontinuity };
  }
}
