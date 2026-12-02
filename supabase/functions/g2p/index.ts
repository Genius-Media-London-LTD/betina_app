// Genius2Play → BETina (integration brief, work package 3): Genius2Play keeps
// its alert engine, BETina's Telegram bot delivers. Server to server only.
//
//   POST   /g2p/telegram/link-code   { user_ref }
//          → { code, url, expires_at }   start link to the bot, valid 15 minutes, one use
//   GET    /g2p/telegram/link?user_ref=…
//          → { linked, linked_at, deliverable, reason }
//   DELETE /g2p/telegram/link?user_ref=…
//          → { linked: false }           "disconnect Telegram" on Genius2Play
//   POST   /g2p/telegram/send        { user_ref, text, button?: { text, url } }
//          header Idempotency-Key: one key per alert and person
//          → { delivered: true }  |  404 not_linked · 409 age_not_confirmed | muted
//            · 410 blocked · 422 invalid_… · 429 daily_limit · 502 telegram_error
//
// Every call: Authorization: Bearer <G2P_SERVER_KEY>. The key is issued by
// Dejan and lives only in the two secret stores. user_ref is the Genius2Play
// user id today and the central user id once the accounts are merged.
//
// The bot redeems the code (telegram-bot, "/start g2p_<code>"), asks for the
// 18+ confirmation as always, and only then alerts are delivered. /stop in the
// chat mutes them, /forget removes the link.
//
// Deploy: supabase functions deploy g2p   (verify_jwt = false, config.toml)
// Env:    G2P_SERVER_KEY (32+ characters), TELEGRAM_BOT_TOKEN,
//         SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { handleRequest, PARTNER, Store } from './core.ts';

const BOT = 'GeniusBETina_bot';
const HISTORY_TURNS = 30; // as in telegram-bot

const db = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');

/** Database errors must not pass as "nothing there". */
// deno-lint-ignore no-explicit-any
function must<T>(r: { data: T; error: any }): T {
  if (r.error) throw new Error(r.error.message ?? 'database error');
  return r.data;
}

const store: Store = {
  async putCode(code, userRef, expiresAt) {
    must(await db.from('partner_link_codes').delete().eq('partner', PARTNER).eq('user_ref', userRef));
    must(await db.from('partner_link_codes').insert({ code, partner: PARTNER, user_ref: userRef, expires_at: expiresAt }));
    if (Math.random() < 0.05) {
      await db.from('partner_link_codes').delete().lt('expires_at', new Date().toISOString());
      await db.from('partner_sends').delete().lt('created_at', new Date(Date.now() - 3 * 86_400_000).toISOString());
    }
  },
  async getLink(userRef) {
    return must(await db.from('partner_telegram_links').select('chat_id, linked_at, blocked')
      .eq('partner', PARTNER).eq('user_ref', userRef).maybeSingle());
  },
  async deleteLink(userRef) {
    must(await db.from('partner_telegram_links').delete().eq('partner', PARTNER).eq('user_ref', userRef));
    must(await db.from('partner_link_codes').delete().eq('partner', PARTNER).eq('user_ref', userRef));
  },
  async getChat(chatId) {
    return must(await db.from('telegram_chats').select('adult, proactive').eq('chat_id', chatId).maybeSingle());
  },
  async claimSend(key, userRef) {
    const { error } = await db.from('partner_sends').insert({ partner: PARTNER, idem_key: key, user_ref: userRef, status: 'pending' });
    if (!error) return true;
    if (error.code === '23505') return false; // this key was used before
    throw new Error(error.message);
  },
  async sendStatus(key) {
    const row = must(await db.from('partner_sends').select('status').eq('partner', PARTNER).eq('idem_key', key).maybeSingle());
    return row?.status ?? null;
  },
  async finishSend(key, status) {
    must(await db.from('partner_sends').update({ status }).eq('partner', PARTNER).eq('idem_key', key));
  },
  async releaseSend(key) {
    must(await db.from('partner_sends').delete().eq('partner', PARTNER).eq('idem_key', key).eq('status', 'pending'));
  },
  async deliveredSince(userRef, since) {
    const { count, error } = await db.from('partner_sends').select('idem_key', { count: 'exact', head: true })
      .eq('partner', PARTNER).eq('user_ref', userRef).eq('status', 'delivered').gte('created_at', since);
    if (error) throw new Error(error.message);
    return count ?? 0;
  },
  async markBlocked(userRef, chatId) {
    await db.from('partner_telegram_links').update({ blocked: true }).eq('partner', PARTNER).eq('user_ref', userRef);
    await db.from('telegram_chats').update({ proactive: false }).eq('chat_id', chatId);
  },
  async remember(chatId, text) {
    const { data } = await db.from('telegram_chats').select('history').eq('chat_id', chatId).maybeSingle();
    const history = [...(Array.isArray(data?.history) ? data.history : []), { role: 'assistant', content: text }].slice(-HISTORY_TURNS);
    await db.from('telegram_chats').update({ history }).eq('chat_id', chatId);
  },
};

async function telegram(chatId: number, text: string, button: { text: string; url: string } | null) {
  const token = Deno.env.get('TELEGRAM_BOT_TOKEN') ?? '';
  if (!token) return { ok: false };
  const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId, text, link_preview_options: { is_disabled: true },
      ...(button ? { reply_markup: { inline_keyboard: [[button]] } } : {}),
    }),
    signal: AbortSignal.timeout(8000),
  }).then((x) => x.json()).catch(() => ({ ok: false }));
  return { ok: r.ok === true, status: r.error_code as number | undefined };
}

Deno.serve(async (req) => {
  try {
    return await handleRequest(req, { key: Deno.env.get('G2P_SERVER_KEY') ?? '', bot: BOT, store, telegram });
  } catch (e) {
    console.error('g2p', String(e));
    return new Response(JSON.stringify({ error: 'internal' }), { status: 500, headers: { 'content-type': 'application/json' } });
  }
});
