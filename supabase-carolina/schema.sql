-- Carolina sin CRM (07/12/2026): estado mínimo de la función en la nube.
-- Solo la usa la propia función (service role); sin políticas = nadie más puede leer ni escribir.
create table if not exists carolina_config (
  id int primary key default 1 check (id = 1),
  enabled boolean not null default true,      -- interruptor general
  solo_numero text                             -- si se rellena, Carolina SOLO contesta a ese número (pruebas)
);
insert into carolina_config (id) values (1) on conflict do nothing;

create table if not exists carolina_chats (
  phone text primary key,
  conversation_id text,
  account_id text,
  retell_chat_id text,
  chat_started_at timestamptz,
  last_event_id text,
  pending text[] not null default '{}',
  paused_until timestamptz,                    -- intervención humana (Ramón contesta desde la app) => pausa
  last_media_reply_at timestamptz,
  turns_day date,
  turns int not null default 0,
  updated_at timestamptz not null default now()
);

create table if not exists carolina_events (event_id text primary key, at timestamptz not null default now());

create table if not exists carolina_log (
  id bigserial primary key,
  at timestamptz not null default now(),
  phone text,
  direction text,        -- entrante / saliente / nota
  text text,
  detail text
);

alter table carolina_config enable row level security;
alter table carolina_chats enable row level security;
alter table carolina_events enable row level security;
alter table carolina_log enable row level security;
