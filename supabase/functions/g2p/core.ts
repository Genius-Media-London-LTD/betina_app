// Genius2Play → BETina: the request logic, without any import, so it runs in
// Deno (the edge function) and in Node (tests/g2p.test.mjs) alike. index.ts
// supplies the database and Telegram.

export const PARTNER = 'g2p';
export const CODE_TTL_MS = 15 * 60_000;      // a start link is valid this long
export const SENDS_PER_DAY = 40;             // alerts per person in 24 hours
export const MAX_TEXT = 600;
const BUTTON_HOST = /(^|\.)genius2play\.com$/i; // an alert button may only open Genius2Play
const REF = /^[A-Za-z0-9_-]{1,64}$/;
const IDEM = /^[A-Za-z0-9_.:-]{8,128}$/;

export type Link = { chat_id: number; linked_at: string; blocked: boolean };
export type ChatState = { adult: boolean; proactive: boolean };
export type Button = { text: string; url: string };

export interface Store {
  /** Replaces any earlier code of this person. */
  putCode(code: string, userRef: string, expiresAt: string): Promise<void>;
  getLink(userRef: string): Promise<Link | null>;
  deleteLink(userRef: string): Promise<void>;
  getChat(chatId: number): Promise<ChatState | null>;
  /** False when this key was claimed before. */
  claimSend(key: string, userRef: string): Promise<boolean>;
  sendStatus(key: string): Promise<string | null>;
  finishSend(key: string, status: 'delivered' | 'blocked'): Promise<void>;
  releaseSend(key: string): Promise<void>;
  deliveredSince(userRef: string, since: string): Promise<number>;
  /** They blocked the bot: no more messages from her side. */
  markBlocked(userRef: string, chatId: number): Promise<void>;
  /** She should know what she texted when they answer. */
  remember(chatId: number, text: string): Promise<void>;
}

export interface Deps {
  key: string;                                   // G2P_SERVER_KEY
  bot: string;                                   // bot username without @
  store: Store;
  /** Sends one message; `status` is Telegram's error code when it refused. */
  telegram(chatId: number, text: string, button: Button | null): Promise<{ ok: boolean; status?: number }>;
  now?: () => number;
  randomCode?: () => string;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const fail = (status: number, code: string) => json({ error: code }, status);

async function sameSecret(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest('SHA-256', enc.encode(s))));
  const u = new Uint8Array(x), v = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < u.length; i++) diff |= u[i] ^ v[i];
  return diff === 0;
}

function newCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** No long dash in anything BETina says. */
export const tidy = (text: string) => text.replace(/\s*—\s*/g, ', ').replace(/–/g, '-').trim();

function readButton(raw: unknown): Button | null | 'invalid' {
  if (raw === undefined || raw === null) return null;
  const b = raw as { text?: unknown; url?: unknown };
  if (typeof b.text !== 'string' || typeof b.url !== 'string') return 'invalid';
  const text = tidy(b.text);
  if (!text || text.length > 40) return 'invalid';
  let url: URL;
  try { url = new URL(b.url); } catch { return 'invalid'; }
  if (url.protocol !== 'https:' || !BUTTON_HOST.test(url.hostname) || url.username || url.password) return 'invalid';
  return { text, url: url.toString() };
}

export async function handleRequest(req: Request, deps: Deps): Promise<Response> {
  const now = deps.now ?? Date.now;
  if (deps.key.length < 32) return fail(503, 'not_configured');
  const auth = req.headers.get('authorization') ?? '';
  if (!auth.startsWith('Bearer ') || !(await sameSecret(auth.slice(7), deps.key))) return fail(401, 'unauthorized');

  const url = new URL(req.url);
  const path = url.pathname.replace(/^.*?\/g2p(?=\/|$)/, '').replace(/\/+$/, '');
  const route = `${req.method} ${path}`;
  const { store } = deps;

  if (route === 'GET /telegram/link' || route === 'DELETE /telegram/link') {
    const userRef = url.searchParams.get('user_ref') ?? '';
    if (!REF.test(userRef)) return fail(422, 'invalid_user_ref');
    if (req.method === 'DELETE') {
      await store.deleteLink(userRef);
      return json({ linked: false });
    }
    const link = await store.getLink(userRef);
    if (!link) return json({ linked: false });
    const chat = await store.getChat(link.chat_id);
    if (!chat) return json({ linked: false });
    return json({
      linked: true, linked_at: link.linked_at,
      // What a send would answer right now.
      deliverable: chat.adult && chat.proactive && !link.blocked,
      reason: link.blocked ? 'blocked' : !chat.adult ? 'age_not_confirmed' : !chat.proactive ? 'muted' : null,
    });
  }

  if (req.method !== 'POST') return fail(404, 'not_found');
  // deno-lint-ignore no-explicit-any
  const body: any = await req.json().catch(() => null);
  if (!body || typeof body !== 'object') return fail(422, 'invalid_json');
  const userRef = typeof body.user_ref === 'string' ? body.user_ref : '';
  if (!REF.test(userRef)) return fail(422, 'invalid_user_ref');

  if (path === '/telegram/link-code') {
    const code = (deps.randomCode ?? newCode)();
    const expiresAt = new Date(now() + CODE_TTL_MS).toISOString();
    await store.putCode(code, userRef, expiresAt);
    return json({ code, url: `https://t.me/${deps.bot}?start=${PARTNER}_${code}`, expires_at: expiresAt });
  }

  if (path === '/telegram/send') {
    const key = req.headers.get('idempotency-key') ?? '';
    if (!IDEM.test(key)) return fail(422, 'invalid_idempotency_key');
    const text = typeof body.text === 'string' ? tidy(body.text) : '';
    if (!text || text.length > MAX_TEXT) return fail(422, 'invalid_text');
    const button = readButton(body.button);
    if (button === 'invalid') return fail(422, 'invalid_button');

    // A repeat of a delivered alert is answered, not sent again.
    if (!(await store.claimSend(key, userRef))) {
      const status = await store.sendStatus(key);
      if (status === 'delivered') return json({ delivered: true, duplicate: true });
      if (status === 'blocked') return fail(410, 'blocked');
      return fail(409, 'in_progress');
    }
    // Everything below either finishes the claim or releases it, so a later
    // retry with the same key can still deliver.
    try {
      const link = await store.getLink(userRef);
      const chat = link ? await store.getChat(link.chat_id) : null;
      const refuse = !link || !chat ? [404, 'not_linked'] as const
        : link.blocked ? [410, 'blocked'] as const
        : !chat.adult ? [409, 'age_not_confirmed'] as const   // the bot is for adults; they have not confirmed yet
        : !chat.proactive ? [409, 'muted'] as const           // they sent /stop to the bot
        : (await store.deliveredSince(userRef, new Date(now() - 86_400_000).toISOString())) >= SENDS_PER_DAY ? [429, 'daily_limit'] as const
        : null;
      if (refuse || !link) {
        await store.releaseSend(key);
        return fail(refuse?.[0] ?? 404, refuse?.[1] ?? 'not_linked');
      }
      const sent = await deps.telegram(link.chat_id, text, button);
      if (sent.ok) {
        await store.finishSend(key, 'delivered');
        await store.remember(link.chat_id, text);
        return json({ delivered: true });
      }
      if (sent.status === 403) {
        await store.markBlocked(userRef, link.chat_id);
        await store.finishSend(key, 'blocked');
        return fail(410, 'blocked');
      }
      await store.releaseSend(key);
      return fail(502, 'telegram_error');
    } catch (e) {
      await store.releaseSend(key).catch(() => {});
      throw e;
    }
  }

  return fail(404, 'not_found');
}
