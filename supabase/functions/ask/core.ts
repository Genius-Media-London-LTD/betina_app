// Ask BETina on Genius2Play (integration brief, work package 4): the request
// logic without any import, so it runs in Deno (the edge function) and in Node
// (tests/ask.test.mjs). index.ts supplies the database, the model and the tools.

export const VISITOR_PER_DAY = 5;        // answers per visitor address and day
export const VISITORS_PER_DAY = 2000;    // all visitors together: the cost ceiling
export const USER_PER_DAY = 60;          // answers per signed-in person and day
export const MAX_QUESTION = 500;
export const MAX_ROUNDS = 4;             // model calls per answer (tool lookups in between)
const MAX_PAGE_CHARS = 1500;
const HISTORY_TURNS = 8;
const LANGS = ['en', 'de', 'es', 'pt', 'fr', 'it', 'ro', 'tr', 'hr'];
const ORIGIN = /^https:\/\/([a-z0-9-]+\.)*genius2play\.com$/i;

export type Turn = { role: 'user' | 'assistant'; content: string };
export type Person = { id: string; name: string | null; lang: string | null; xp: number; memories: string[]; history: Turn[] };
export type Page = { type: string; url: string; title: string; context: Record<string, string> };
// deno-lint-ignore no-explicit-any
export type Block = Record<string, any>;

export interface Deps {
  /** Other origins that may call (staging, local development), exact matches. */
  extraOrigins: string[];
  /** Genius2Play's server key: lets its server ask on behalf of a visitor (visitor_id instead of the address). */
  serverKey: string;
  /** The signed-in person behind a session token, null when the token is not valid. */
  person(token: string): Promise<Person | null>;
  /** Counts one answer if the limit allows it. */
  claim(kind: 'visitor' | 'user' | 'all', key: string, limit: number): Promise<boolean>;
  /** A stable, non-reversible key for a visitor address. */
  visitorKey(address: string): Promise<string>;
  /** One streamed model call; resolves to the Anthropic response. */
  model(system: string, messages: unknown[], signedIn: boolean): Promise<Response>;
  /** Runs one of BETina's lookups. */
  tool(name: string, input: unknown, person: Person | null, lang: string): Promise<string>;
  prompt(o: { lang: string; page: Page; person: Person | null }): string;
  /** Keeps the exchange in the person's chat, so the app shows the same conversation. */
  save(person: Person, question: string, answer: string): Promise<void>;
  /** What she says when the day's answers are used up. */
  limitLine(lang: string, signedIn: boolean): string;
}

const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max) : '');
/** No long dash in anything BETina says. */
export const tidy = (text: string) => text.replace(/\s?—\s?/g, ', ').replace(/–/g, '-');

function readPage(raw: unknown): Page {
  // deno-lint-ignore no-explicit-any
  const p = (raw && typeof raw === 'object' ? raw : {}) as any;
  const context: Record<string, string> = {};
  let used = 0;
  if (p.context && typeof p.context === 'object') {
    for (const [k, v] of Object.entries(p.context).slice(0, 20)) {
      const key = clean(k, 40), val = clean(typeof v === 'number' ? String(v) : v, 300);
      if (!key || !val || used + key.length + val.length > MAX_PAGE_CHARS) continue;
      context[key] = val;
      used += key.length + val.length;
    }
  }
  return { type: clean(p.type, 40) || 'page', url: clean(p.url, 300), title: clean(p.title, 200), context };
}

function readHistory(raw: unknown): Turn[] {
  if (!Array.isArray(raw)) return [];
  const turns = raw.slice(-HISTORY_TURNS)
    .map((t) => ({ role: t?.role === 'assistant' ? 'assistant' as const : 'user' as const, content: clean(t?.content, 1200) }))
    .filter((t) => t.content);
  while (turns.length && turns[0].role !== 'user') turns.shift();
  return turns;
}

async function sameSecret(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest('SHA-256', enc.encode(s))));
  const u = new Uint8Array(x), v = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < u.length; i++) diff |= u[i] ^ v[i];
  return diff === 0;
}

/**
 * Reads one streamed model answer: passes text on as it arrives and rebuilds
 * the content blocks (text, tool calls, thinking) so they can be sent back
 * unchanged when she used a tool.
 */
export async function readStream(res: Response, onText: (t: string) => void): Promise<{ blocks: Block[]; stop: string }> {
  const blocks: Block[] = [];
  const partial: Record<number, string> = {};
  let stop = '';
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  // deno-lint-ignore no-explicit-any
  const take = (ev: any) => {
    if (ev.type === 'content_block_start') {
      blocks[ev.index] = { ...ev.content_block };
      if (ev.content_block.type === 'tool_use' || ev.content_block.type === 'server_tool_use') partial[ev.index] = '';
    } else if (ev.type === 'content_block_delta') {
      const b = blocks[ev.index], d = ev.delta;
      if (!b || !d) return;
      if (d.type === 'text_delta') { b.text = (b.text ?? '') + d.text; onText(d.text); }
      else if (d.type === 'input_json_delta') partial[ev.index] = (partial[ev.index] ?? '') + d.partial_json;
      else if (d.type === 'thinking_delta') b.thinking = (b.thinking ?? '') + d.thinking;
      else if (d.type === 'signature_delta') b.signature = d.signature;
      else if (d.type === 'citations_delta') b.citations = [...(b.citations ?? []), d.citation];
    } else if (ev.type === 'content_block_stop') {
      if (partial[ev.index] !== undefined) {
        try { blocks[ev.index].input = partial[ev.index] ? JSON.parse(partial[ev.index]) : {}; } catch { blocks[ev.index].input = {}; }
      }
    } else if (ev.type === 'message_delta') {
      stop = ev.delta?.stop_reason ?? stop;
    } else if (ev.type === 'error') {
      throw new Error(`model stream: ${ev.error?.type ?? 'error'}`);
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    buf += dec.decode(value ?? new Uint8Array(), { stream: !done });
    let cut: number;
    while ((cut = buf.indexOf('\n\n')) !== -1) {
      const frame = buf.slice(0, cut);
      buf = buf.slice(cut + 2);
      const data = frame.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
      if (data && data !== '[DONE]') take(JSON.parse(data));
    }
    if (done) break;
  }
  return { blocks: blocks.filter(Boolean), stop };
}

export async function handleRequest(req: Request, deps: Deps): Promise<Response> {
  const origin = req.headers.get('origin') ?? '';
  const allowed = !origin || ORIGIN.test(origin) || deps.extraOrigins.includes(origin);
  const cors: Record<string, string> = {
    'access-control-allow-origin': allowed && origin ? origin : 'https://www.genius2play.com',
    'access-control-allow-headers': 'authorization, content-type, apikey, x-client-info',
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-max-age': '600',
    vary: 'Origin',
  };
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...cors, 'content-type': 'application/json', 'cache-control': 'no-store' } });

  if (req.method === 'OPTIONS') return new Response(null, { status: allowed ? 204 : 403, headers: cors });
  if (!allowed) return json({ error: 'origin_not_allowed' }, 403);
  if (req.method !== 'POST') return json({ error: 'not_found' }, 404);

  // deno-lint-ignore no-explicit-any
  const body: any = await req.json().catch(() => null);
  if (!body || typeof body !== 'object') return json({ error: 'invalid_json' }, 422);
  const question = clean(body.question, MAX_QUESTION + 1);
  if (!question || question.length > MAX_QUESTION) return json({ error: 'invalid_question' }, 422);
  const page = readPage(body.page);

  // Who is asking: a signed-in person (their session token), a visitor in the
  // browser (their address), or a visitor behind Genius2Play's server.
  const bearer = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  const viaServer = deps.serverKey.length >= 32 && bearer.length >= 32 && await sameSecret(bearer, deps.serverKey);
  const person = bearer && !viaServer && bearer.split('.').length === 3 ? await deps.person(bearer) : null;
  if (bearer && !viaServer && !person && body.require_user === true) return json({ error: 'session_invalid' }, 401);

  const asked = clean(body.lang, 5).slice(0, 2).toLowerCase();
  const lang = LANGS.includes(asked) ? asked : (person?.lang && LANGS.includes(person.lang) ? person.lang : 'en');

  let ok: boolean;
  if (person) {
    ok = await deps.claim('user', person.id, USER_PER_DAY);
  } else {
    const visitorId = viaServer ? clean(body.visitor_id, 80) : '';
    if (viaServer && !/^[A-Za-z0-9_-]{8,80}$/.test(visitorId)) return json({ error: 'invalid_visitor_id' }, 422);
    const address = (req.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || 'unknown';
    const key = await deps.visitorKey(viaServer ? `id:${visitorId}` : `ip:${address}`);
    // The person's own limit first, so one busy visitor cannot use up everyone's day.
    ok = await deps.claim('visitor', key, VISITOR_PER_DAY) && await deps.claim('all', 'visitors', VISITORS_PER_DAY);
  }
  if (!ok) {
    return json({ error: person ? 'daily_limit' : 'visitor_limit', signed_in: Boolean(person), message: deps.limitLine(lang, Boolean(person)) }, 429);
  }

  const history = person ? person.history.slice(-HISTORY_TURNS) : readHistory(body.history);
  while (history.length && history[0].role !== 'user') history.shift();
  // deno-lint-ignore no-explicit-any
  const messages: any[] = [...history, { role: 'user', content: question }];
  const system = deps.prompt({ lang, page, person });
  const wantsStream = body.stream !== false;

  const run = async (emit: (t: string) => void): Promise<string> => {
    let answer = '';
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const res = await deps.model(system, messages, Boolean(person));
      if (!res.ok || !res.body) throw new Error(`model ${res.status}`);
      const { blocks, stop } = await readStream(res, (t) => { const out = tidy(t); answer += out; emit(out); });
      if (stop !== 'tool_use') break;
      messages.push({ role: 'assistant', content: blocks });
      const results = [];
      for (const b of blocks) {
        if (b.type !== 'tool_use') continue;
        results.push({ type: 'tool_result', tool_use_id: b.id, content: await deps.tool(b.name, b.input, person, lang).catch(() => 'That lookup failed, no data right now.') });
      }
      messages.push({ role: 'user', content: results });
      if (answer && !/\s$/.test(answer)) { answer += ' '; emit(' '); }
    }
    answer = answer.trim();
    if (person && answer) await deps.save(person, question, answer).catch(() => {});
    return answer;
  };

  if (!wantsStream) {
    try {
      return json({ answer: await run(() => {}), signed_in: Boolean(person) });
    } catch (e) {
      console.error('ask', String(e));
      return json({ error: 'unavailable' }, 502);
    }
  }

  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(ctl) {
      const send = (event: string, data: unknown) => ctl.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      try {
        const answer = await run((text) => { if (text) send('delta', { text }); });
        send('done', { answer, signed_in: Boolean(person) });
      } catch (e) {
        console.error('ask', String(e));
        send('error', { error: 'unavailable' });
      }
      ctl.close();
    },
  });
  return new Response(stream, { headers: { ...cors, 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' } });
}
