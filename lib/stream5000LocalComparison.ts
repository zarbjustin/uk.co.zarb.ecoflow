import { createConnection, isIPv4, Socket } from 'net';
import { isSupportedStream5000Sn } from './stream5000Models';

// Offsets, base address and high-word-first encoding from EcoFlow's official
// HA register schema and Modbus client at 7744eb167c07ed25a1b371835c894d505a47af5b.
// Only D1 identity and S2 system telemetry can be read through this interface.
const reads = [{ offset: 3, words: 8 }, { offset: 0x0208, words: 7 }] as const;
const addressBase = 40001;
const unit = 1;

type LocalReading = { systemSoc: number | null; systemBatteryW: number | null; systemGridW: number | null; receivedAt: number };

function privateAddress(value: unknown): value is string {
  if (typeof value !== 'string' || !isIPv4(value)) return false;
  const [a, b] = value.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

type Endpoint = { host: string; port: number };
type Service = { address?: unknown; port?: unknown; txt?: { serial?: unknown } };

/** Resolve only the paired unit. Homey can return the SRV port as a string. */
export function discoveredBatteryEndpoint(service: Service | undefined, serial: string): Endpoint {
  if (!service || typeof service.txt?.serial !== 'string'
    || service.txt.serial.toUpperCase() !== serial || !privateAddress(service.address)) throw Error('discovery');
  const rawPort = service.port;
  const port = typeof rawPort === 'string' && /^[0-9]{1,5}$/.test(rawPort) ? Number(rawPort) : rawPort;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) throw Error('discovery');
  return { host: service.address, port };
}

/** A single owner-initiated comparison. No scan, polling, retry, heartbeat or write command. */
export async function readLocalStream5000(host: unknown, expectedSerial: string,
  connect: (options: Endpoint) => Socket = createConnection, port = 502): Promise<LocalReading> {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !privateAddress(host) || typeof expectedSerial !== 'string'
    || !/^[A-Z0-9]{8,16}$/.test(expectedSerial) || !isSupportedStream5000Sn(expectedSerial)) throw Error('invalid');
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port });
    let step = 0;
    let buffer = Buffer.alloc(0);
    const fail = (reason: string) => {
      reject(Error(reason)); socket.destroy();
    };
    const deadline = setTimeout(() => fail('timeout'), 4000);
    const request = () => {
      const frame = Buffer.from([0, step + 1, 0, 0, 0, 6, unit, 3, 0, 0, 0, reads[step].words]);
      frame.writeUInt16BE(addressBase + reads[step].offset, 8);
      socket.write(frame);
    };
    socket.once('connect', request);
    socket.on('error', () => fail('unavailable'));
    socket.once('close', () => {
      clearTimeout(deadline); reject(Error('unavailable'));
    });
    socket.on('data', (chunk: Buffer) => {
      if (socket.destroyed) return;
      const bytes = reads[step].words * 2;
      if (buffer.length + chunk.length > bytes + 9) {
        fail('protocol'); return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 8) return;
      if (buffer.readUInt16BE(0) !== step + 1 || buffer.readUInt16BE(2) !== 0
        || buffer.readUInt16BE(4) !== bytes + 3 || buffer[6] !== unit || buffer[7] !== 3) {
        fail('protocol'); return;
      }
      if (buffer.length < bytes + 9) return;
      if (buffer[8] !== bytes) {
        fail('protocol'); return;
      }
      if (step === 0) {
        if (buffer.toString('latin1', 9).replace(/\0+$/, '') !== expectedSerial) {
          fail('identity'); return;
        }
        step++; buffer = Buffer.alloc(0); request(); return;
      }
      const grid = buffer.readFloatBE(9);
      const battery = buffer.readFloatBE(17);
      const soc = buffer.readUInt16BE(21);
      resolve({
        systemGridW: Number.isFinite(grid) ? grid : null,
        systemBatteryW: Number.isFinite(battery) ? battery : null,
        systemSoc: soc <= 100 ? soc : null,
        receivedAt: Date.now(),
      });
      socket.destroy();
    });
  });
}
