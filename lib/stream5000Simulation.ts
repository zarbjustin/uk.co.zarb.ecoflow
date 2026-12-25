import type Homey from 'homey';
import { randomUUID } from 'crypto';

// These cards operate on a fictional battery only. Never pass live power,
// limits, targets, device identities or settings into the scenario itself.
type Outcome = 'ready' | 'interrupted' | 'restored' | 'unknown'
  | 'target' | 'expired' | 'conflict' | 'cancelled' | 'stopped';
type Result = {
  event: Outcome; native: boolean | null; above: boolean | null; capacity: boolean | null;
  strategy?: string; exclusive?: boolean; healthy?: boolean; surplus?: boolean;
  watts: number | null; minutes: number | null;
};
type Ticket = { result: Result; id: string; epoch: number; at: number };
const within = (v: unknown, max: number): v is number => typeof v === 'number'
  && Number.isSafeInteger(v) && v > 0 && v <= max;
const uncertain: Result = {
  event: 'unknown', native: null, above: null, capacity: null, watts: null, minutes: null,
};

export function example(args: any, returning: boolean): Result {
  const {
    scenario, strategy, watts, minutes,
  } = args ?? {};
  if (returning) {
    if (scenario === 'lost') return { ...uncertain };
    if (scenario === 'cancelled' || scenario === 'stopped') return { ...uncertain, event: scenario };
    if (scenario !== 'confirmed') throw Error('scenario');
    return {
      event: 'restored', native: true, above: null, capacity: null, watts: null, minutes: null,
    };
  }
  if (!['charge', 'discharge', 'solar'].includes(strategy)
    || !within(watts, 500) || !within(minutes, 30)
    || !['clear', 'scheduled', 'lost', 'reserve', 'limited', 'other', 'target', 'expired', 'conflict', 'offline', 'noSurplus'].includes(scenario)) throw Error('scenario');
  if (scenario === 'lost') return { ...uncertain };
  if (scenario === 'target' || scenario === 'expired') return { ...uncertain, event: scenario };
  if (scenario === 'conflict') return { ...uncertain, event: 'conflict', exclusive: false };
  if (scenario === 'offline') return { ...uncertain, event: 'interrupted', healthy: false };
  if (scenario === 'noSurplus' && strategy !== 'solar') throw Error('scenario');
  const scheduled = scenario === 'scheduled';
  const above = scenario !== 'reserve';
  const capacity = watts <= (scenario === 'limited' ? 50 : 500);
  const ready = scenario !== 'noSurplus' && !scheduled && scenario !== 'other' && capacity && (strategy !== 'discharge' || above);
  return {
    event: ready ? 'ready' : 'interrupted',
    strategy,
    healthy: true,
    surplus: strategy === 'solar' ? scenario !== 'noSurplus' : undefined,
    exclusive: !scheduled && scenario !== 'other',
    native: scheduled,
    capacity,
    above,
    // The example has 200 W of export with a 50 W buffer.
    watts: ready ? Math.min(watts, strategy === 'solar' ? 150 : 500) : null,
    minutes: ready ? minutes : null,
  };
}

// Short-lived, per-device practice state. No timer, persistence, command,
// capability, existing preview trigger or link to an actual control route.
export class BatterySimulation {
  private last?: Ticket;
  private next = 0;
  private lastCheck = 0;
  private pending = false;

  clear() {
    this.last = undefined;
  }

  current(epoch: number | null, now = Date.now()) {
    const ticket = this.last;
    if (ticket && Number.isSafeInteger(now) && ticket.epoch === epoch
      && now >= this.lastCheck && now - ticket.at < 15000) {
      this.lastCheck = now;
      return ticket;
    }
    this.clear();
    return undefined;
  }

  async run(args: any, returning: boolean, epoch: number | null, publish: (ticket: Ticket) => Promise<void>) {
    const now = Date.now();
    if (epoch === null || !Number.isSafeInteger(epoch) || !Number.isSafeInteger(now)
      || this.pending || now < this.next) throw Error('busy');
    this.clear();
    const result = example(args, returning);
    const ticket = {
      result, at: now, epoch, id: randomUUID(),
    };
    this.next = now + 10000;
    this.lastCheck = now;
    this.last = ticket;
    this.pending = true;
    try {
      await publish(ticket);
    } catch {
      this.clear();
      throw Error('event');
    } finally {
      this.pending = false;
    }
  }
}

export function registerBatterySimulation(homey: Homey.App['homey']) {
  const trigger = homey.flow.getDeviceTriggerCard?.('stream_5000_simulation_event');
  const error = (key: string) => Error(homey.__(`battery_simulation.${key}`));
  trigger?.registerRunListener(({ device, event }: any, state: any) => {
    const active = device.currentSimulation();
    return !!active && active.id === state?.id && active.result.event === event;
  });
  homey.flow.getConditionCard('stream_5000_simulation_check').registerRunListener(({ device, check }: any) => {
    const r: Result | undefined = device.currentSimulation()?.result;
    if (!r || r.event === 'unknown') throw error('expired');
    let value: boolean | null = null;
    if (check === 'ready') value = r.event === 'ready';
    if (check === 'exclusive') value = r.exclusive ?? null;
    if (check === 'healthy') value = r.healthy ?? null;
    if (check === 'surplus') value = r.surplus ?? null;
    if (r.strategy) {
      if (check === 'chargeOK' && r.strategy === 'charge') value = r.event === 'ready';
      if (check === 'dischargeOK' && r.strategy === 'discharge') value = r.event === 'ready';
    }
    if (check === 'native') value = r.native;
    if (check === 'capacity') value = r.capacity;
    if (check === 'reserve') value = r.above;
    // Missing or expired evidence cannot satisfy an inverted condition.
    if (value === null) throw error('expired');
    return value;
  });
  for (const kind of ['plan', 'return']) {
    homey.flow.getActionCard?.(`stream_5000_simulate_${kind}`).registerRunListener(async (args: any) => {
      try {
        if (!trigger) throw Error('event');
        const { strategy } = args;
        await args.device.simulateBattery(args, kind === 'return', async (ticket: Ticket) => {
          const { event, watts, minutes } = ticket.result;
          const text = (key: string) => homey.__(`battery_simulation.${key}`);
          const label = [text('simulated'), text(event === 'expired' ? 'planExpired' : event)];
          if (event === 'ready') label.push(text(strategy), `${watts} W`, `${minutes} min`);
          await trigger.trigger(args.device, { example: label.join(' · ') }, { id: ticket.id });
        });
        return true;
      } catch {
        throw error('invalid');
      }
    });
  }
}
