// Shared validation for host/port inputs and safe error messages. Both the
// control bridge and the connection service must agree on these rules: a
// mismatch there would let one layer accept what the other rejects.

export function normalizeHost(value, field) {
  const host = typeof value === 'string' ? value.trim() : '';
  let valid;
  if (/^[\d.]+$/.test(host)) {
    const parts = host.split('.');
    valid = parts.length === 4 && parts.every((part) => (
      /^\d{1,3}$/.test(part) && Number(part) <= 255
    ));
  } else {
    valid = host.length <= 253 && host.split('.').every((label) => (
      label.length >= 1
      && label.length <= 63
      && /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label)
    ));
  }
  if (!valid) throw new Error(`${field} must be a valid IPv4 address or hostname`);
  return host;
}

export function normalizePort(value, field) {
  const text = typeof value === 'string' ? value.trim() : value;
  const port = typeof text === 'number' ? text : (
    typeof text === 'string' && /^\d+$/.test(text) ? Number(text) : NaN
  );
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${field} must be an integer between 1 and 65535`);
  }
  return port;
}

export function errorDetail(err, fallback) {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  return fallback;
}

export function redactedErrorDetail(err, pairingCode, fallback) {
  const detail = errorDetail(err, fallback);
  return pairingCode ? detail.split(pairingCode).join('[redacted]') || fallback : detail;
}

export function redactedError(err, pairingCode, fallback = 'wireless connection failed') {
  return new Error(redactedErrorDetail(err, pairingCode, fallback));
}
