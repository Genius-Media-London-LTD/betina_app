// Ask BETina (supabase/functions/ask/core.ts) with a scripted model.
// Run: node --test tests/ask.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest, readStream, VISITOR_PER_DAY } from '../supabase/functions/ask/core.ts';

const sse = (events) => new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
const textAnswer = (...parts) => sse([
  { type: 'message_start', message: {} },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  ...parts.map((text) => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })),
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
  { type: 'message_stop' },
]);
const toolCall = () => sse([
  { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'check the score' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig123' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'one sec' } },
  { type: 'content_block_stop', index: 1 },
  { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'tu_1', name: 'get_live_scores', input: {} } },
  { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"query":' } },
  { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"Arsenal"}' } },
  { type: 'content_block_stop', index: 2 },
  { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
]);

function world() {
  const w = { counts: new Map(), script: [], calls: [], tools: [], saved: [], people: new Map(), prompts: [] };
  w.deps = {
    extraOrigins: ['http://localhost:3000'], serverKey: 's'.repeat(40),
    async person(token) { return w.people.get(token) ?? null; },
    async claim(kind, key, limit) {
      const k = `${kind}|${key}`, n = w.counts.get(k) ?? 0;
      if (n >= limit) return false;
      w.counts.set(k, n + 1);
      return true;
    },
    async visitorKey(address) { return `h(${address})`; },
    async model(system, messages, signedIn) { w.calls.push({ system, messages: structuredClone(messages), signedIn }); return w.script.shift() ?? textAnswer('ok'); },
    async tool(name, input) { w.tools.push({ name, input }); return 'Arsenal 2-1 Chelsea, 78th minute'; },
    prompt(o) { w.prompts.push(o); return 'SYSTEM'; },
    async save(person, question, answer) { w.saved.push({ id: person.id, question, answer }); },
    limitLine: (lang, signedIn) => `limit:${lang}:${signedIn}`,
  };
  w.ask = async (body, { origin = 'https://www.genius2play.com', token, ip = '1.2.3.4', method = 'POST' } = {}) => {
    const headers = { 'content-type': 'application/json', 'x-forwarded-for': `${ip}, 10.0.0.1` };
    if (origin) headers.origin = origin;
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await handleRequest(new Request('https://x.supabase.co/functions/v1/ask', { method, headers, body: method === 'POST' ? JSON.stringify(body) : undefined }), w.deps);
    const text = await res.text();
    const type = res.headers.get('content-type') ?? '';
    const events = type.includes('event-stream')
      ? text.trim().split('\n\n').map((f) => ({ event: f.match(/^event: (.*)$/m)[1], data: JSON.parse(f.match(/^data: (.*)$/m)[1]) }))
      : null;
    return { status: res.status, headers: res.headers, body: events ? null : (text ? JSON.parse(text) : null), events };
  };
  return w;
}

test('readStream rebuilds text, thinking and tool input', async () => {
  let seen = '';
  const { blocks, stop } = await readStream(toolCall(), (t) => { seen += t; });
  assert.equal(stop, 'tool_use');
  assert.equal(seen, 'one sec');
  assert.deepEqual(blocks, [
    { type: 'thinking', thinking: 'check the score', signature: 'sig123' },
    { type: 'text', text: 'one sec' },
    { type: 'tool_use', id: 'tu_1', name: 'get_live_scores', input: { query: 'Arsenal' } },
  ]);
});

test('visitor: the answer streams, nothing is saved, the page reaches the prompt', async () => {
  const w = world();
  w.script = [textAnswer('Arsenal lead ', '2–1 — Saka again')];
  const r = await w.ask({ question: 'who is winning?', lang: 'fr-CD', page: { type: 'match', url: 'https://www.genius2play.com/fr-cd/football/matches/x', title: 'Arsenal v Chelsea', context: { home: 'Arsenal', away: 'Chelsea', junk: { a: 1 }, score: 2 } } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('access-control-allow-origin'), 'https://www.genius2play.com');
  assert.deepEqual(r.events.map((e) => e.event), ['delta', 'delta', 'done']);
  assert.deepEqual(r.events.at(-1).data, { answer: 'Arsenal lead 2-1, Saka again', signed_in: false }); // no long dash
  assert.equal(w.prompts[0].lang, 'fr');
  assert.deepEqual(w.prompts[0].page.context, { home: 'Arsenal', away: 'Chelsea', score: '2' });
  assert.equal(w.prompts[0].person, null);
  assert.equal(w.calls[0].signedIn, false);
  assert.deepEqual(w.saved, []);
});

test('visitor: five answers a day per address, then her invitation', async () => {
  const w = world();
  for (let i = 0; i < VISITOR_PER_DAY; i++) assert.equal((await w.ask({ question: 'hi', stream: false })).status, 200);
  const over = await w.ask({ question: 'hi', lang: 'de', stream: false });
  assert.deepEqual([over.status, over.body], [429, { error: 'visitor_limit', signed_in: false, message: 'limit:de:false' }]);
  assert.equal(w.calls.length, VISITOR_PER_DAY);
  assert.equal((await w.ask({ question: 'hi', stream: false }, { ip: '5.6.7.8' })).status, 200); // another address is not affected
});

test('a tool round: blocks go back unchanged, the lookup result follows', async () => {
  const w = world();
  w.script = [toolCall(), textAnswer('2-1 for Arsenal')];
  const r = await w.ask({ question: 'score?', stream: false, history: [{ role: 'assistant', content: 'stray' }, { role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }] });
  assert.deepEqual(r.body, { answer: 'one sec 2-1 for Arsenal', signed_in: false });
  assert.deepEqual(w.tools, [{ name: 'get_live_scores', input: { query: 'Arsenal' } }]);
  const second = w.calls[1].messages;
  assert.deepEqual(second.slice(0, 3), [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }, { role: 'user', content: 'score?' }]);
  assert.equal(second[3].role, 'assistant');
  assert.deepEqual(second[3].content[0], { type: 'thinking', thinking: 'check the score', signature: 'sig123' });
  assert.deepEqual(second[4], { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'Arsenal 2-1 Chelsea, 78th minute' }] });
});

test('signed in: own history, own limit, the exchange is saved', async () => {
  const w = world();
  const token = 'aaa.bbb.ccc';
  w.people.set(token, { id: 'user-1', name: 'Ana', lang: 'es', xp: 1200, memories: ['supports Arsenal'], history: [{ role: 'user', content: 'hola' }, { role: 'assistant', content: 'hola Ana' }] });
  w.script = [textAnswer('claro')];
  const r = await w.ask({ question: 'y hoy?', stream: false, history: [{ role: 'user', content: 'ignored for signed-in people' }] }, { token });
  assert.deepEqual(r.body, { answer: 'claro', signed_in: true });
  assert.equal(w.prompts[0].lang, 'es'); // from the profile when the page sends none
  assert.equal(w.calls[0].signedIn, true);
  assert.deepEqual(w.calls[0].messages, [{ role: 'user', content: 'hola' }, { role: 'assistant', content: 'hola Ana' }, { role: 'user', content: 'y hoy?' }]);
  assert.deepEqual(w.saved, [{ id: 'user-1', question: 'y hoy?', answer: 'claro' }]);
  assert.deepEqual([...w.counts.keys()], ['user|user-1']);
});

test('an expired session is treated as a visitor unless the page insists', async () => {
  const w = world();
  assert.deepEqual((await w.ask({ question: 'hi', stream: false }, { token: 'old.old.old' })).body, { answer: 'ok', signed_in: false });
  const strict = await w.ask({ question: 'hi', stream: false, require_user: true }, { token: 'old.old.old' });
  assert.deepEqual([strict.status, strict.body.error], [401, 'session_invalid']);
});

test('Genius2Play server may ask for a visitor, counted by visitor id', async () => {
  const w = world();
  const key = 's'.repeat(40);
  assert.equal((await w.ask({ question: 'hi', stream: false }, { token: key, origin: null })).body.error, 'invalid_visitor_id');
  assert.equal((await w.ask({ question: 'hi', stream: false, visitor_id: 'visitor-0001' }, { token: key, origin: null })).status, 200);
  assert.deepEqual([...w.counts.keys()], ['visitor|h(id:visitor-0001)', 'all|visitors']);
});

test('origins and input checks', async () => {
  const w = world();
  assert.equal((await w.ask({ question: 'hi' }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await w.ask({ question: 'hi' }, { origin: 'https://genius2play.com.evil.example' })).status, 403);
  assert.equal((await w.ask({ question: 'hi', stream: false }, { origin: 'https://staging.genius2play.com' })).status, 200);
  assert.equal((await w.ask({ question: 'hi', stream: false }, { origin: 'http://localhost:3000' })).status, 200);
  assert.equal((await w.ask(null, { method: 'OPTIONS' })).status, 204);
  assert.equal((await w.ask(null, { method: 'OPTIONS', origin: 'https://evil.example' })).status, 403);
  assert.equal((await w.ask({ question: '' })).body.error, 'invalid_question');
  assert.equal((await w.ask({ question: 'x'.repeat(501) })).body.error, 'invalid_question');
  assert.equal(w.calls.length, 2);
});

test('a model failure ends the stream with an error event', async () => {
  const w = world();
  w.script = [new Response('nope', { status: 529 })];
  const r = await w.ask({ question: 'hi' });
  assert.deepEqual(r.events, [{ event: 'error', data: { error: 'unavailable' } }]);
});
