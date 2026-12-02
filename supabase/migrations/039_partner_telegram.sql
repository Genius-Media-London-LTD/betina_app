-- Genius2Play alerts through BETina's Telegram bot (integration brief, work
-- package 3; Dejan's go 2026-12-03). Genius2Play keeps its alert engine and
-- calls the function `g2p`; BETina's bot delivers. The bot token never leaves
-- this side.
--
--   partner_link_codes     one-time codes for the start link t.me/<bot>?start=g2p_<code>
--   partner_telegram_links which Telegram chat belongs to which Genius2Play
--                          user (user_ref = their user id today, the central
--                          user id once the accounts are merged)
--   partner_sends          idempotency keys of delivered alerts (and the daily cap)
--
-- All three are for the service role only. /forget in the chat deletes the
-- telegram_chats row and with it the link.

create table if not exists public.partner_link_codes (
  code        text primary key,
  partner     text not null,
  user_ref    text not null,
  expires_at  timestamptz not null,
  created_at  timestamptz not null default now()
);
create index if not exists partner_link_codes_user on public.partner_link_codes (partner, user_ref);
alter table public.partner_link_codes enable row level security;

create table if not exists public.partner_telegram_links (
  partner     text not null,
  user_ref    text not null,
  chat_id     bigint not null references public.telegram_chats(chat_id) on delete cascade,
  linked_at   timestamptz not null default now(),
  greeted     boolean not null default false,  -- she has confirmed the link in the chat
  blocked     boolean not null default false,  -- Telegram refused: they blocked the bot
  primary key (partner, user_ref)
);
-- One Genius2Play account per Telegram chat: linking a second one replaces the first.
create unique index if not exists partner_telegram_links_chat on public.partner_telegram_links (partner, chat_id);
alter table public.partner_telegram_links enable row level security;

create table if not exists public.partner_sends (
  partner     text not null,
  idem_key    text not null,
  user_ref    text not null,
  status      text not null,                   -- 'pending' | 'delivered' | 'blocked'
  created_at  timestamptz not null default now(),
  primary key (partner, idem_key)
);
create index if not exists partner_sends_user on public.partner_sends (partner, user_ref, created_at);
alter table public.partner_sends enable row level security;
