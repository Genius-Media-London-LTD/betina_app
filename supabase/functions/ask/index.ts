// Ask BETina on Genius2Play (integration brief, work package 4). Called from
// the browser on genius2play.com; the answer streams back.
//
//   POST /ask
//   { question, lang?, page?: { type, url, title, context: { … } },
//     history?: [{ role, content }], stream?: false }
//   Authorization: Bearer <the person's session token>     signed-in: same
//       conversation and memory as in the BETina app, 60 answers a day
//   no Authorization                                        visitor: 5 answers
//       a day per address, no memory; `history` carries the page's own thread
//   Authorization: Bearer <G2P_SERVER_KEY> + visitor_id     Genius2Play's server
//       asking for a visitor
//
//   → text/event-stream:  event: delta {text} … event: done {answer, signed_in}
//     (or JSON { answer, signed_in } with stream: false)
//   → 429 { error: visitor_limit | daily_limit, message }   message = her line
//     inviting them to the free account
//
// No GeniusBet account data is read here. Origins: genius2play.com and its
// subdomains, plus ASK_EXTRA_ORIGINS (comma separated, for staging and local
// development).
//
// Deploy: supabase functions deploy ask   (verify_jwt = false, config.toml)
// Env:    ANTHROPIC_API_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
//         G2P_SERVER_KEY (optional here), ASK_EXTRA_ORIGINS (optional)

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { g2pPrompt, MatchEvent, NewsItem } from '../_shared/betina-persona.ts';
import { handleRequest, Person } from './core.ts';

const ANTHROPIC_API_KEY = Deno.env.get('ANTHROPIC_API_KEY') ?? '';
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const MODEL = 'claude-haiku-5-5';
const API = 'https://api.betina.geniusbet.com';
const TIERS: [string, number][] = [['INITIATE', 0], ['THINKER', 1000], ['ANALYST', 3000], ['MASTERMIND', 8000], ['GENIUS', 20000]];
// The GeniusBet site of an edition (integration brief, work package 5).
const SITES: [RegExp, string][] = [
  [/\/[a-z]{2}-ng(\/|$)/i, 'geniusbet.ng'], [/\/[a-z]{2}-gn(\/|$)/i, 'www.geniusbet.com.gn'],
  [/\/[a-z]{2}-cd(\/|$)/i, 'geniusbet.cd'], [/\/[a-z]{2}-sv(\/|$)/i, 'geniusbet.sv'], [/\/[a-z]{2}-sl(\/|$)/i, 'geniusbet.sl'],
];

const db = createClient(Deno.env.get('SUPABASE_URL') ?? '', SERVICE_KEY);

const TOOLS = [
  { name: 'search_team', description: 'Find a sports team by name across any sport to get its id, sport and league. Call this first for a team you do not already have an id for.', input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  { name: 'get_fixtures', description: "A team's upcoming matches. Needs a team id from search_team.", input_schema: { type: 'object', properties: { team_id: { type: 'string' } }, required: ['team_id'] } },
  { name: 'get_results', description: "A team's recent finished matches with scores. Needs a team id from search_team.", input_schema: { type: 'object', properties: { team_id: { type: 'string' } }, required: ['team_id'] } },
  { name: 'get_live_scores', description: "Football live scores right now, plus today's and yesterday's results and kick-off times with goal scorers. Optional query: team, league or country; empty for the biggest live games.", input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: [] } },
  { name: 'get_news', description: 'Latest sports headlines. Optional sport filter.', input_schema: { type: 'object', properties: { sport: { type: 'string' } }, required: [] } },
];
const USER_TOOLS = [
  { type: 'web_search_20250305', name: 'web_search', max_uses: 3 },
  { name: 'remember_fact', description: 'Save a lasting fact or preference the person shares so you recall it next time. Only worthwhile things, not small talk.', input_schema: { type: 'object', properties: { fact: { type: 'string' } }, required: ['fact'] } },
];

const compact = (e: MatchEvent) => ({ home: e.home, away: e.away, score: e.homeScore != null && e.awayScore != null ? `${e.homeScore}-${e.awayScore}` : null, date: e.date, time: e.time ? e.time.slice(0, 5) : null, league: e.league });
const get = (path: string) => fetch(`${API}${path}`, { signal: AbortSignal.timeout(8000) }).then((r) => r.json());

// deno-lint-ignore no-explicit-any
async function tool(name: string, input: any, person: Person | null, lang: string): Promise<string> {
  if (name === 'search_team') {
    const d = await get(`/v1/sports/teams?t=${encodeURIComponent(String(input?.query ?? ''))}`);
    // deno-lint-ignore no-explicit-any
    return JSON.stringify((d.teams ?? []).slice(0, 5).map((t: any) => ({ id: t.idTeam, name: t.strTeam, sport: t.strSport, league: t.strLeague })));
  }
  if (name === 'get_fixtures' || name === 'get_results') {
    const d = await get(`/v1/sports/team/${encodeURIComponent(String(input?.team_id ?? ''))}/${name === 'get_fixtures' ? 'next' : 'last'}`);
    return JSON.stringify((d.events ?? []).slice(0, 5).map(compact));
  }
  if (name === 'get_live_scores') {
    return (await get(`/v1/live/find?q=${encodeURIComponent(String(input?.query ?? ''))}`)).answer ?? 'No live data right now.';
  }
  if (name === 'get_news') {
    const sport = typeof input?.sport === 'string' && input.sport ? input.sport : 'sport';
    const d = await get(`/v1/news?sport=${encodeURIComponent(sport)}&count=8&lang=${encodeURIComponent(lang)}`);
    return JSON.stringify((d.items ?? []).slice(0, 8).map((n: NewsItem) => n.title));
  }
  if (name === 'remember_fact') {
    if (!person) return 'Not signed in.';
    const { error } = await db.from('betina_memories').insert({ user_id: person.id, content: String(input?.fact ?? '').trim().slice(0, 300) });
    return error ? 'Could not save.' : 'Saved.';
  }
  return 'Unknown tool.';
}

async function person(token: string): Promise<Person | null> {
  const { data: { user } } = await db.auth.getUser(token);
  if (!user) return null;
  const [{ data: prof }, { data: mem }, { data: msgs }] = await Promise.all([
    db.from('profiles').select('name, language, xp_points').eq('id', user.id).maybeSingle(),
    db.from('betina_memories').select('content').eq('user_id', user.id).order('created_at', { ascending: false }).limit(20),
    db.from('chat_messages').select('role, content').eq('user_id', user.id).order('created_at', { ascending: false }).limit(8),
  ]);
  return {
    id: user.id, name: prof?.name ?? null, lang: prof?.language ?? null, xp: Number(prof?.xp_points ?? 0),
    // deno-lint-ignore no-explicit-any
    memories: (mem ?? []).map((m: any) => String(m.content)),
    // deno-lint-ignore no-explicit-any
    history: (msgs ?? []).reverse().map((m: any) => ({ role: m.role === 'assistant' ? 'assistant' as const : 'user' as const, content: String(m.content).slice(0, 1200) })),
  };
}

/** HMAC of the address: the table never holds an address anyone could read back. */
async function visitorKey(address: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(`ask:${SERVICE_KEY}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(address));
  return [...new Uint8Array(sig)].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');
}

const LIMIT: Record<string, [string, string]> = {
  en: ["that's my free answers for today 😄 make the free account and I'll remember you, with XP and match alerts on top", "that's a lot of questions for one day 😄 I'm back tomorrow"],
  de: ['das waren meine Gratis-Antworten für heute 😄 mach dir das kostenlose Konto, dann merke ich mir dich, mit XP und Spiel-Alarmen obendrauf', 'das waren heute ganz schön viele Fragen 😄 morgen bin ich wieder da'],
  es: ['esas eran mis respuestas gratis de hoy 😄 crea la cuenta gratuita y me acordaré de ti, con XP y alertas de partidos', 'hoy han sido muchas preguntas 😄 mañana vuelvo'],
  fr: ["c'étaient mes réponses gratuites du jour 😄 crée le compte gratuit et je me souviendrai de toi, avec des XP et des alertes de match", "ça fait beaucoup de questions pour aujourd'hui 😄 je reviens demain"],
  pt: ['essas eram as minhas respostas grátis de hoje 😄 cria a conta gratuita e eu lembro-me de ti, com XP e alertas de jogos', 'hoje foram muitas perguntas 😄 amanhã estou de volta'],
};

Deno.serve(async (req) => {
  try {
    return await handleRequest(req, {
      extraOrigins: (Deno.env.get('ASK_EXTRA_ORIGINS') ?? '').split(',').map((s) => s.trim()).filter(Boolean),
      serverKey: Deno.env.get('G2P_SERVER_KEY') ?? '',
      person,
      visitorKey,
      tool,
      async claim(kind, key, limit) {
        const { data, error } = await db.rpc('ask_claim', { p_kind: kind, p_key: key, p_limit: limit });
        if (error) throw new Error(error.message);
        return data === true;
      },
      model(system, messages, signedIn) {
        return fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
          body: JSON.stringify({
            model: MODEL, max_tokens: 2048, output_config: { effort: 'low' }, stream: true,
            system, tools: signedIn ? [...TOOLS, ...USER_TOOLS] : TOOLS, messages,
          }),
        });
      },
      prompt({ lang, page, person }) {
        const xp = person?.xp ?? 0;
        return g2pPrompt({
          lang, page, now: new Date().toISOString().slice(0, 16).replace('T', ' '),
          site: SITES.find(([re]) => re.test(page.url))?.[1] ?? 'geniusbet.com',
          person: person ? { name: person.name, xp, tier: TIERS.filter(([, min]) => xp >= min).at(-1)![0], memories: person.memories } : null,
        });
      },
      async save(p, question, answer) {
        const now = Date.now();
        await db.from('chat_messages').insert([
          { user_id: p.id, role: 'user', content: question, created_at: new Date(now - 1000).toISOString() },
          { user_id: p.id, role: 'assistant', content: answer, created_at: new Date(now).toISOString() },
        ]);
      },
      limitLine: (lang, signedIn) => (LIMIT[lang] ?? LIMIT.en)[signedIn ? 1 : 0],
    });
  } catch (e) {
    console.error('ask', String(e));
    return new Response(JSON.stringify({ error: 'internal' }), { status: 500, headers: { 'content-type': 'application/json' } });
  }
});
