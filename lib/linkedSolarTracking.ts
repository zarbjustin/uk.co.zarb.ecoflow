import type Homey from 'homey';

// A separate, verified Modbus PV measurement may explain a silent system PV
// total. It must never become the Solar reading, a Flow tag or a kWh source.
type Reading = { watts: number; at: number; epoch: object };
type Pair = { tile: Reading; local: Reading; since: number };

export class LinkedSolarTracking {
  private pair?: Pair;
  private displayed = false;
  private pending = false;
  private desired = false;

  private display(device: Homey.Device, value: boolean) {
    this.desired = value;
    if (this.pending || this.displayed === value) return;
    this.pending = true;
    const apply = async () => {
      while (this.desired !== this.displayed) {
        const show = this.desired;
        if (show) await device.setWarning(device.homey.__('solar5000.disagreement'));
        else await device.unsetWarning();
        this.displayed = show;
      }
    };
    apply().catch(() => { /* Retry on the next observation. */ }).finally(() => {
      this.pending = false;
    });
  }

  reset(device: Homey.Device) {
    this.pair = undefined;
    this.display(device, false);
  }

  observe(device: Homey.Device, main: string, tile: Reading, now: number) {
    let local: Reading | undefined;
    try {
      const sources = device.homey.drivers.getDriver('stream_5000_system').getDevices()
        .map((battery: any) => battery.localSolarReference?.(main)).filter(Boolean);
      if (sources.length === 1) [local] = sources;
    } catch { /* No independent reporter. */ }
    const fresh = (at: number) => Number.isSafeInteger(at) && at > 0 && now >= at && now - at < 20000;
    if (!local || !local.epoch || !tile.epoch || !fresh(local.at) || !fresh(tile.at)
      || tile.watts !== 0 || !Number.isFinite(local.watts) || local.watts < 50 || local.watts > 100000) {
      this.reset(device);
      return;
    }
    const previous = this.pair;
    if (!previous || previous.tile.epoch !== tile.epoch || previous.local.epoch !== local.epoch
      || tile.at < previous.tile.at || local.at < previous.local.at
      || tile.at - previous.tile.at > 30000 || local.at - previous.local.at > 30000) {
      this.pair = { tile, local, since: Math.max(tile.at, local.at) };
      this.display(device, false);
      return;
    }
    if (tile.at === previous.tile.at || local.at === previous.local.at) return;
    this.pair = { tile, local, since: previous.since };
    this.display(device, Math.min(tile.at, local.at) - previous.since >= 120000);
  }

  get warning() {
    return this.desired;
  }
}
