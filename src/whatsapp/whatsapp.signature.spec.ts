import { createHmac } from 'node:crypto';
import { checkSignature, signBody, verifyTokenMatches } from './whatsapp.signature.js';

describe('WhatsApp webhook signature', () => {
  const secret = 'app-secret-for-tests';
  const body = Buffer.from('{"object":"whatsapp_business_account","entry":[{"id":"1","changes":[]}]}');
  const good = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

  it('accepts the HMAC-SHA256 of the raw body', () => {
    expect(checkSignature(body, good, secret)).toBe('ok');
    expect(checkSignature(body.toString('utf8'), good, secret)).toBe('ok');
    expect(checkSignature(body, good.toUpperCase().replace('SHA256=', 'sha256='), secret)).toBe('ok');
    expect(signBody(body, secret)).toBe(good);
  });

  it('rejects a wrong signature, a changed body and another secret', () => {
    expect(checkSignature(body, `sha256=${'0'.repeat(64)}`, secret)).toBe('bad_signature');
    expect(checkSignature(Buffer.from(`${body.toString()} `), good, secret)).toBe('bad_signature');
    expect(checkSignature(body, signBody(body, 'someone-elses-secret'), secret)).toBe('bad_signature');
    expect(checkSignature(body, 'sha1=abcdef', secret)).toBe('bad_signature');
    expect(checkSignature(body, 'sha256=not-hex', secret)).toBe('bad_signature');
  });

  it('is byte exact: re-serialised JSON does not verify', () => {
    const raw = Buffer.from('{"text":"caf\\u00e9 5\\/11"}');
    const sig = signBody(raw, secret);
    expect(checkSignature(raw, sig, secret)).toBe('ok');
    expect(checkSignature(JSON.stringify(JSON.parse(raw.toString())), sig, secret)).toBe('bad_signature');
  });

  it('refuses when the header is missing', () => {
    expect(checkSignature(body, undefined, secret)).toBe('no_signature');
    expect(checkSignature(body, '', secret)).toBe('no_signature');
    expect(checkSignature(undefined, good, secret)).toBe('no_signature');
  });

  it('refuses everything when no secret is configured', () => {
    expect(checkSignature(body, good, undefined)).toBe('no_secret');
    expect(checkSignature(body, good, '')).toBe('no_secret');
    expect(checkSignature(body, signBody(body, ''), '')).toBe('no_secret');
  });

  it('compares the verify token, and refuses when none is configured', () => {
    expect(verifyTokenMatches('abc', 'abc')).toBe(true);
    expect(verifyTokenMatches('abd', 'abc')).toBe(false);
    expect(verifyTokenMatches('abcd', 'abc')).toBe(false);
    expect(verifyTokenMatches('abc', undefined)).toBe(false);
    expect(verifyTokenMatches('', '')).toBe(false);
    expect(verifyTokenMatches(undefined, 'abc')).toBe(false);
  });
});
