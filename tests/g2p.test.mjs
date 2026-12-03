// Genius2Play endpoints (supabase/functions/g2p/core.ts) against an in-memory store.
// Run: node --test tests/g2p.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest, SENDS_PER_DAY, standing, tidy } from '../supabase/functions/g2p/core.ts';

const KEY = 'k'.repeat(40);

function world() {
  const w = {
    codes: new Map(), links: new Map(), chats: new Map(), sends: new Map(), out: [], remembered: [],
    telegramResult: { ok: true }, clock: Date.parse('2026-12-03T12:00:00Z'),
  };
  w.store = {
    async putCode(code, userRef, expiresAt) {
      for (const [c, v] of w.codes) if (v.userRef === userRef) w.codes.delete(c);
      w.codes.set(code, { userRef, expiresAt });
    },
    async getLink(userRef) { return w.links.get(userRef) ?? null; },
    async deleteLink(userRef) { w.links.delete(userRef); },
    async getChat(chatId) { return w.chats.get(chatId) ?? null; },
    async claimSend(key, userRef) {
      if (w.sends.has(key)) return false;
      w.sends.set(key, { userRef, status: 'pending', at: w.clock });
      return true;
    },
    async sendStatus(key) { return w.sends.get(key)?.status ?? null; },
    async finishSend(key, status) { w.sends.get(key).status = status; },
    async releaseSend(key) { if (w.sends.get(key)?.status === 'pending') w.sends.delete(key); },
    async deliveredSince(userRef, since) {
      return [...w.sends.values()].filter((s) => s.userRef === userRef && s.status === 'delivered' && s.at >= Date.parse(since)).length;
    },
    async markBlocked(userRef, chatId) { w.links.get(userRef).blocked = true; w.chats.get(chatId).proactive = false; },
    async remember(chatId, text) { w.remembered.push({ chatId, text }); },
    // Stands in for the SQL function partner_award_xp: one value, repeat = duplicate.
    async awardXp(userId, event, ref) {
      if (!w.xp.has(userId)) return { status: 'unknown_user' };
      if (event !== 'team_followed') return { status: 'unknown_event' };
      if (!ref) return { status: 'ref_required' };
      const key = `${userId}|${event}|${ref}`;
      if (w.ledger.has(key)) return { status: 'duplicate', awarded: 0, xp: w.xp.get(userId) };
      w.ledger.add(key);
      w.xp.set(userId, w.xp.get(userId) + 3);
      return { status: 'awarded', awarded: 3, xp: w.xp.get(userId) };
    },
    async getXp(userId) { return w.xp.get(userId) ?? null; },
    async touchAccount(userId, externalId, imported) { w.accounts.set(userId, { externalId: externalId ?? w.accounts.get(userId)?.externalId ?? null, imported }); },
    async findUser(email) { return { user_id: w.emails.get(email) ?? null, has_unverified: w.unverified.has(email) }; },
    async createUser(email) { const id = `00000000-0000-4000-8000-${String(w.emails.size + 1).padStart(12, '0')}`; w.emails.set(email, id); w.xp.set(id, 100); return id; },
    async fillProfile(userId, name, language) { w.profiles.set(userId, { name, language }); },
    async deletedAfter(afterId, limit) { return w.deletions.filter((d) => d.id > afterId).slice(0, limit); },
  };
  Object.assign(w, { xp: new Map(), ledger: new Set(), accounts: new Map(), emails: new Map(), unverified: new Set(), profiles: new Map(), deletions: [] });
  let n = 0;
  w.deps = {
    key: KEY, bot: 'GeniusBETina_bot', store: w.store, now: () => w.clock, randomCode: () => `code${String(++n).padStart(6, '0')}`,
    async telegram(chatId, text, button) { w.out.push({ chatId, text, button }); return w.telegramResult; },
  };
  w.call = async (method, path, { body, key = KEY, idem } = {}) => {
    const headers = { 'content-type': 'application/json' };
    if (key !== null) headers.authorization = `Bearer ${key}`;
    if (idem) headers['idempotency-key'] = idem;
    const res = await handleRequest(new Request(`https://x.supabase.co/functions/v1/g2p${path}`, {
      method, headers, body: body ? JSON.stringify(body) : undefined,
    }), w.deps);
    return { status: res.status, body: await res.json() };
  };
  w.linked = (userRef = 'u1', chatId = 77, chat = { adult: true, proactive: true }) => {
    w.links.set(userRef, { chat_id: chatId, linked_at: '2026-12-03T11:00:00.000Z', blocked: false });
    w.chats.set(chatId, chat);
  };
  return w;
}

test('refuses without the key, with a wrong key, and when no key is configured', async () => {
  const w = world();
  assert.equal((await w.call('POST', '/telegram/link-code', { body: { user_ref: 'u1' }, key: null })).status, 401);
  assert.equal((await w.call('POST', '/telegram/link-code', { body: { user_ref: 'u1' }, key: 'x'.repeat(40) })).status, 401);
  w.deps.key = '';
  const r = await w.call('POST', '/telegram/link-code', { body: { user_ref: 'u1' }, key: '' });
  assert.deepEqual([r.status, r.body.error], [503, 'not_configured']);
});

test('link code: a start link to the bot, valid 15 minutes, one open code per person', async () => {
  const w = world();
  const a = await w.call('POST', '/telegram/link-code', { body: { user_ref: 'u1' } });
  assert.equal(a.status, 200);
  assert.equal(a.body.url, `https://t.me/GeniusBETina_bot?start=g2p_${a.body.code}`);
  assert.equal(a.body.expires_at, '2026-12-03T12:15:00.000Z');
  const b = await w.call('POST', '/telegram/link-code', { body: { user_ref: 'u1' } });
  assert.deepEqual([...w.codes.keys()], [b.body.code]);
  assert.equal((await w.call('POST', '/telegram/link-code', { body: { user_ref: 'bad ref!' } })).status, 422);
});

test('link status and disconnect', async () => {
  const w = world();
  assert.deepEqual((await w.call('GET', '/telegram/link?user_ref=u1')).body, { linked: false });
  w.linked('u1', 77, { adult: false, proactive: true });
  const s = await w.call('GET', '/telegram/link?user_ref=u1');
  assert.deepEqual([s.body.linked, s.body.deliverable, s.body.reason], [true, false, 'age_not_confirmed']);
  w.chats.get(77).adult = true;
  assert.equal((await w.call('GET', '/telegram/link?user_ref=u1')).body.deliverable, true);
  assert.deepEqual((await w.call('DELETE', '/telegram/link?user_ref=u1')).body, { linked: false });
  assert.equal(w.links.size, 0);
});

test('send: delivers once, with the button, and she remembers it', async () => {
  const w = world();
  w.linked();
  const body = { user_ref: 'u1', text: 'Goal! Arsenal 1–0 Chelsea — Saka, 23rd minute', button: { text: 'Open match', url: 'https://www.genius2play.com/en/football/matches/x' } };
  const a = await w.call('POST', '/telegram/send', { body, idem: 'goal-123-u1' });
  assert.deepEqual([a.status, a.body], [200, { delivered: true }]);
  assert.equal(w.out.length, 1);
  assert.equal(w.out[0].chatId, 77);
  assert.equal(w.out[0].text, 'Goal! Arsenal 1-0 Chelsea, Saka, 23rd minute'); // no long dash
  assert.equal(w.out[0].button.url, 'https://www.genius2play.com/en/football/matches/x');
  assert.deepEqual(w.remembered, [{ chatId: 77, text: 'Goal! Arsenal 1-0 Chelsea, Saka, 23rd minute' }]);
  const again = await w.call('POST', '/telegram/send', { body, idem: 'goal-123-u1' });
  assert.deepEqual([again.status, again.body], [200, { delivered: true, duplicate: true }]);
  assert.equal(w.out.length, 1);
});

test('send: what is refused before Telegram is called', async () => {
  const w = world();
  const send = (body, idem = 'key-00000001') => w.call('POST', '/telegram/send', { body, idem });
  assert.equal((await w.call('POST', '/telegram/send', { body: { user_ref: 'u1', text: 'hi' } })).body.error, 'invalid_idempotency_key');
  assert.equal((await send({ user_ref: 'u1', text: '' })).body.error, 'invalid_text');
  assert.equal((await send({ user_ref: 'u1', text: 'x'.repeat(601) })).body.error, 'invalid_text');
  for (const url of ['https://evil.example/x', 'http://www.genius2play.com/x', 'https://genius2play.com.evil.example/x', 'https://a@genius2play.com/x', 'nope']) {
    assert.equal((await send({ user_ref: 'u1', text: 'hi', button: { text: 'Open', url } })).body.error, 'invalid_button', url);
  }
  const none = await send({ user_ref: 'u1', text: 'hi' });
  assert.deepEqual([none.status, none.body.error], [404, 'not_linked']);
  w.linked('u1', 77, { adult: false, proactive: true });
  assert.deepEqual((await send({ user_ref: 'u1', text: 'hi' })).body, { error: 'age_not_confirmed' });
  w.chats.get(77).adult = true; w.chats.get(77).proactive = false;
  const muted = await send({ user_ref: 'u1', text: 'hi' });
  assert.deepEqual([muted.status, muted.body.error], [409, 'muted']);
  assert.equal(w.out.length, 0);
  // None of these used up the key: once they confirm, the same alert goes out.
  w.chats.get(77).proactive = true;
  assert.equal((await send({ user_ref: 'u1', text: 'hi' })).status, 200);
});

test('send: a blocked bot stops further sends, a Telegram hiccup can be retried', async () => {
  const w = world();
  w.linked();
  w.telegramResult = { ok: false, status: 500 };
  const hiccup = await w.call('POST', '/telegram/send', { body: { user_ref: 'u1', text: 'hi' }, idem: 'key-00000001' });
  assert.deepEqual([hiccup.status, hiccup.body.error], [502, 'telegram_error']);
  w.telegramResult = { ok: true };
  assert.equal((await w.call('POST', '/telegram/send', { body: { user_ref: 'u1', text: 'hi' }, idem: 'key-00000001' })).status, 200);
  w.telegramResult = { ok: false, status: 403 };
  const blocked = await w.call('POST', '/telegram/send', { body: { user_ref: 'u1', text: 'hi' }, idem: 'key-00000002' });
  assert.deepEqual([blocked.status, blocked.body.error], [410, 'blocked']);
  assert.equal(w.links.get('u1').blocked, true);
  w.telegramResult = { ok: true };
  const after = await w.call('POST', '/telegram/send', { body: { user_ref: 'u1', text: 'hi' }, idem: 'key-00000003' });
  assert.equal(after.status, 410);
  assert.equal(w.out.length, 3);
});

test('send: daily limit per person', async () => {
  const w = world();
  w.linked();
  for (let i = 0; i < SENDS_PER_DAY; i++) {
    assert.equal((await w.call('POST', '/telegram/send', { body: { user_ref: 'u1', text: 'hi' }, idem: `key-${String(i).padStart(8, '0')}` })).status, 200);
  }
  const over = await w.call('POST', '/telegram/send', { body: { user_ref: 'u1', text: 'hi' }, idem: 'key-over-0001' });
  assert.deepEqual([over.status, over.body.error], [429, 'daily_limit']);
  w.clock += 86_400_001;
  assert.equal((await w.call('POST', '/telegram/send', { body: { user_ref: 'u1', text: 'hi' }, idem: 'key-next-0001' })).status, 200);
});

test('unknown routes and the dash rule', async () => {
  const w = world();
  assert.equal((await w.call('POST', '/telegram/other', { body: { user_ref: 'u1' } })).status, 404);
  assert.equal((await w.call('PUT', '/telegram/send')).status, 404);
  assert.equal(tidy('a — b'), 'a, b');
});

const U1 = '11111111-1111-4111-8111-111111111111';

test('standing: tier and distance to the next one', () => {
  assert.deepEqual(standing(0), { xp: 0, tier: 'INITIATE', next_tier: 'THINKER', to_next: 1000 });
  assert.deepEqual(standing(999), { xp: 999, tier: 'INITIATE', next_tier: 'THINKER', to_next: 1 });
  assert.deepEqual(standing(1000), { xp: 1000, tier: 'THINKER', next_tier: 'ANALYST', to_next: 2000 });
  assert.deepEqual(standing(25000), { xp: 25000, tier: 'GENIUS', next_tier: null, to_next: 0 });
});

test('xp: an event is booked once and answers with the standing', async () => {
  const w = world();
  w.xp.set(U1, 998);
  const a = await w.call('POST', '/xp/events', { body: { user_id: U1, event: 'team_followed', ref: 'team-42' } });
  assert.deepEqual([a.status, a.body], [200, { status: 'awarded', awarded: 3, xp: 1001, tier: 'THINKER', next_tier: 'ANALYST', to_next: 1999 }]);
  const b = await w.call('POST', '/xp/events', { body: { user_id: U1, event: 'team_followed', ref: 'team-42' } });
  assert.deepEqual([b.body.status, b.body.awarded, b.body.xp], ['duplicate', 0, 1001]);
  assert.deepEqual((await w.call('GET', `/xp?user_id=${U1}`)).body, { xp: 1001, tier: 'THINKER', next_tier: 'ANALYST', to_next: 1999 });
  assert.equal(w.accounts.has(U1), true); // now part of the deletion feed
});

test('xp: what is refused', async () => {
  const w = world();
  w.xp.set(U1, 0);
  const post = (body) => w.call('POST', '/xp/events', { body });
  assert.equal((await post({ user_id: 'not-a-uuid', event: 'team_followed', ref: 'x' })).body.error, 'invalid_user_id');
  assert.equal((await post({ user_id: U1, event: 'Bad Event', ref: 'x' })).body.error, 'invalid_event');
  assert.equal((await post({ user_id: U1, event: 'made_up', ref: 'x' })).body.error, 'unknown_event');
  assert.equal((await post({ user_id: U1, event: 'team_followed' })).body.error, 'ref_required');
  const none = await post({ user_id: '22222222-2222-4222-8222-222222222222', event: 'team_followed', ref: 'x' });
  assert.deepEqual([none.status, none.body.error], [404, 'unknown_user']);
  assert.equal((await w.call('GET', '/xp?user_id=22222222-2222-4222-8222-222222222222')).status, 404);
  assert.equal((await w.call('POST', '/xp/events', { body: { user_id: U1, event: 'team_followed', ref: 'x' }, key: null })).status, 401);
});

test('accounts: import links a verified address or creates the account', async () => {
  const w = world();
  w.emails.set('ana@example.com', U1); w.xp.set(U1, 500);
  const linked = await w.call('POST', '/accounts/import', { body: { email: ' Ana@Example.com ', email_verified: true, external_id: 'cuid_1', name: 'Ana', language: 'es' } });
  assert.deepEqual([linked.status, linked.body], [200, { user_id: U1, created: false }]);
  assert.deepEqual(w.profiles.get(U1), { name: 'Ana', language: null }); // the language she chose stays
  assert.deepEqual(w.accounts.get(U1), { externalId: 'cuid_1', imported: true });
  const made = await w.call('POST', '/accounts/import', { body: { email: 'ben@example.com', email_verified: true, external_id: 'cuid_2', language: 'fr-CD' } });
  assert.equal(made.body.created, true);
  assert.deepEqual(w.profiles.get(made.body.user_id), { name: null, language: 'fr' });
  const again = await w.call('POST', '/accounts/import', { body: { email: 'ben@example.com', email_verified: true, external_id: 'cuid_2' } });
  assert.deepEqual(again.body, { user_id: made.body.user_id, created: false });
});

test('accounts: import refuses unverified and taken addresses', async () => {
  const w = world();
  const post = (body) => w.call('POST', '/accounts/import', { body });
  assert.equal((await post({ email: 'nope', email_verified: true })).body.error, 'invalid_email');
  assert.equal((await post({ email: 'a@example.com' })).body.error, 'email_not_verified');
  assert.equal((await post({ email: 'a@example.com', email_verified: 'true' })).body.error, 'email_not_verified');
  assert.equal((await post({ email: 'a@example.com', email_verified: true, external_id: 'bad id' })).body.error, 'invalid_external_id');
  w.unverified.add('held@example.com');
  const held = await post({ email: 'held@example.com', email_verified: true });
  assert.deepEqual([held.status, held.body.error], [409, 'email_taken_unverified']);
  assert.equal(w.emails.size, 0);
});

test('accounts: deletion feed pages by cursor', async () => {
  const w = world();
  w.deletions = [1, 2, 3].map((id) => ({ id, user_id: U1, external_id: `old${id}`, deleted_at: '2026-12-03T10:00:00Z' }));
  const a = await w.call('GET', '/accounts/deleted?after=0&limit=2');
  assert.deepEqual([a.body.deleted.length, a.body.next_after, a.body.more], [2, 2, true]);
  assert.deepEqual(Object.keys(a.body.deleted[0]), ['user_id', 'external_id', 'deleted_at']);
  const b = await w.call('GET', '/accounts/deleted?after=2&limit=2');
  assert.deepEqual([b.body.deleted.length, b.body.next_after, b.body.more], [1, 3, false]);
  const c = await w.call('GET', '/accounts/deleted?after=3');
  assert.deepEqual(c.body, { deleted: [], next_after: 3, more: false });
  assert.equal((await w.call('GET', '/accounts/deleted?after=-1')).status, 422);
});
