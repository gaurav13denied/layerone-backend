import { areaOf, importSentence, isExcluded, labelOf, looksSecret, routeOf, safeText, sentence, summarize } from './audit.rules.js';

describe('what is kept from a request', () => {
  it('is an allow-list: unknown fields are not even named', () => {
    expect(summarize('crm', { name: 'Orbit Toys', paymentTermsDays: 30, active: false, somethingNew: 'x', apiKey: 'abc', code: '123456', token: 't' })).toEqual([
      { field: 'name', value: 'Orbit Toys' },
      { field: 'paymentTermsDays', value: '30' },
      { field: 'active', value: 'no' },
    ]);
  });
  it('names private fields without their content', () => {
    expect(summarize('crm', { notes: 'owes us money', phone: '98765', email: 'a@b.in', lines: [{ qty: 1 }] })).toEqual([
      { field: 'notes' }, { field: 'phone' }, { field: 'email' }, { field: 'lines' },
    ]);
    // a message or note is named, never copied
    expect(summarize('whatsapp', { text: '#ORDER secret list' })).toEqual([{ field: 'text' }]);
    expect(summarize('billing', { csv: 'a,b,c' })).toEqual([]);
    expect(summarize('files', { data: 'JVBERi0x', file: 'x' })).toEqual([]);
  });
  it("keeps nothing of a WhatsApp connection's token, PIN or account ids", () => {
    expect(summarize('whatsapp', { accessToken: 'EAAG-live-token', token: 'signup-code-123456', pin: '123456', wabaId: '1029384756', phoneNumberId: '5647382910' })).toEqual([]);
    expect(summarize('platform', { accessToken: 'EAAG-live-token', pin: '123456', autoReply: true })).toEqual([{ field: 'autoReply', value: 'yes' }]);
  });
  it('every kind of password field becomes one nameless "password"', () => {
    expect(summarize('account', { currentPassword: 'old-pass-1', newPassword: 'new-pass-2' })).toEqual([{ field: 'password' }]);
    expect(summarize('team', { name: 'Ravi', role: 'manager', password: 'hunter2hunter2' })).toEqual([
      { field: 'name', value: 'Ravi' }, { field: 'role', value: 'manager' }, { field: 'password' },
    ]);
  });
  it('sensitive areas keep very few values; sign-in keeps none', () => {
    expect(summarize('printers', { label: 'Bambu one', identifier: 'me@x.in', reason: 'free text', password: 'p', code: '9', location: 'Pune' })).toEqual([
      { field: 'label', value: 'Bambu one' }, { field: 'identifier' }, { field: 'reason' }, { field: 'password' }, { field: 'location' },
    ].filter((c) => c.field !== 'identifier'));
    expect(summarize('account', { name: 'x', role: 'y' })).toEqual([{ field: 'name' }, { field: 'role' }]);
  });
  it('drops text shaped like a credential even in an allowed field', () => {
    for (const s of ['lo_Ab3dE6gH9jK2mN5pQ8sT', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig', 'password: hunter2', 'Bearer abcdef123456', 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8']) {
      expect(looksSecret(s)).toBe(true);
      expect(safeText(s)).toBeUndefined();
    }
    for (const s of ['PO-2311', 'Orbit Toys', 'Client accepted 90 of 100 pieces', 'WA 10 Oct']) expect(looksSecret(s)).toBe(false);
  });
  it('long values are cut; objects and odd bodies are ignored', () => {
    expect(safeText('x'.repeat(200))!.length).toBe(80);
    expect(safeText({ a: 1 })).toBeUndefined();
    expect(summarize('crm', 'text')).toEqual([]);
    expect(summarize('crm', [{ name: 'a' }])).toEqual([]);
    expect(summarize('crm', Buffer.from('abc'))).toEqual([]);
  });
});

describe('which requests, and the sentence', () => {
  it('leaves out machine calls and POSTs that only read', () => {
    for (const r of ['/connector/sync', '/whatsapp/webhook', '/orders/check', '/payments/preview', '/whatsapp/preview', '/import/:kind/preview', '/auth/refresh', '/leads']) {
      expect(isExcluded(r)).toBe(true);
    }
    // a return check changes the record; a connector key is made by a person
    for (const r of ['/shop/orders/:id/return-check', '/connectors', '/import/:kind/commit', '/orders']) expect(isExcluded(r)).toBe(false);
  });
  it('reads the area from the route', () => {
    expect(routeOf('/api/orders/:id')).toBe('/orders/:id');
    expect([areaOf('/orders/:id'), areaOf('/clients'), areaOf('/users/:id'), areaOf('/parcels'), areaOf('/something-new')]).toEqual(['orders', 'crm', 'team', 'delivery', 'other']);
  });
  it('writes a sentence a person can read', () => {
    expect(sentence('Meera', 'PATCH', '/orders/:id', 'PO-2311')).toBe('Meera changed order PO-2311');
    expect(sentence('Meera', 'DELETE', '/printers/:id')).toBe('Meera changed printer'.replace('changed printer', 'removed a printer'));
    expect(sentence('Meera', 'POST', '/auth/change-password', 'x', 'account')).toBe('Meera changed their password');
    // a route nobody wrote a phrase for still reads well
    expect(sentence('Meera', 'POST', '/gadgets/:id/switch-off', 'G-1')).toBe('Meera used "switch off" on gadget G-1');
    expect(sentence('Meera', 'PATCH', '/gadgets/:id')).toBe('Meera changed gadget');
    expect(importSentence('Meera', 'clients', { created: 12, updated: 1 })).toBe('Meera imported clients from a file: 12 added, 1 updated, 0 skipped, 0 failed');
  });
  it('takes the record name only from naming keys, never a key or token', () => {
    expect(labelOf({ ref: 'PO-2311', number: 4, key: 'lo_secretsecretsecret' }, {})).toBe('PO-2311');
    expect(labelOf({ ok: true }, { name: 'Ring Stand' })).toBe('Ring Stand');
    expect(labelOf({ number: 4, key: 'x', accessToken: 'y' }, { password: 'z' })).toBeUndefined();
    expect(labelOf({ number: '+91 98765 43210' }, {}, 'whatsapp')).toBeUndefined();
    expect(labelOf({ number: 'INV/26-27/0004' }, {}, 'billing')).toBe('INV/26-27/0004');
  });
});
