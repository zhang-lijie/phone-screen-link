import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeHost,
  normalizePort,
  errorDetail,
  redactedErrorDetail,
  redactedError,
} from '../shared/validation.mjs';

test('normalizeHost accepts IPv4 and DNS names but rejects malformed hosts', () => {
  assert.equal(normalizeHost(' 192.168.3.123 ', 'host'), '192.168.3.123');
  assert.equal(normalizeHost('my.phone.local', 'host'), 'my.phone.local');
  assert.throws(() => normalizeHost('999.1.1.1', 'pairHost'), /pairHost/);
  assert.throws(() => normalizeHost('-bad.example', 'host'), /host/);
});

test('normalizePort accepts numbers and numeric strings in range', () => {
  assert.equal(normalizePort(5555, 'port'), 5555);
  assert.equal(normalizePort(' 5555 ', 'port'), 5555);
  assert.throws(() => normalizePort(0, 'port'), /port/);
  assert.throws(() => normalizePort('1.5', 'port'), /port/);
  assert.throws(() => normalizePort('65536', 'port'), /port/);
});

test('errorDetail prefers Error messages, then strings, then fallback', () => {
  assert.equal(errorDetail(new Error('boom'), 'fallback'), 'boom');
  assert.equal(errorDetail('oops', 'fallback'), 'oops');
  assert.equal(errorDetail(new Error(''), 'fallback'), 'fallback');
  assert.equal(errorDetail(null, 'fallback'), 'fallback');
});

test('redactedErrorDetail removes the pairing code from an error message', () => {
  assert.equal(redactedErrorDetail(new Error('pair 123456 failed'), '123456', 'fallback'), 'pair [redacted] failed');
  assert.equal(redactedErrorDetail(new Error('123456'), '123456', 'fallback'), '[redacted]');
  assert.equal(redactedErrorDetail(new Error('boom'), undefined, 'fallback'), 'boom');
});

test('redactedError wraps the redacted detail in an Error', () => {
  const err = redactedError(new Error('pair 123456 failed'), '123456');
  assert.ok(err instanceof Error);
  assert.equal(err.message, 'pair [redacted] failed');
});
