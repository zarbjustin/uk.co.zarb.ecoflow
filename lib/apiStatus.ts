// Never coerce untrusted objects or reflect server messages into Homey errors.
export function apiStatus(value: unknown): string {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 99999999) return String(value);
  if (typeof value === 'string' && /^[0-9]{1,8}$/.test(value)) return value;
  return 'INVALID_STATUS';
}
