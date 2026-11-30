create table public.share_usage (
  singleton boolean primary key default true check (singleton),
  reserved_bytes bigint not null default 0 check (reserved_bytes >= 0),
  day_start timestamptz not null default date_trunc('day', now()),
  day_bytes bigint not null default 0,
  hour_start timestamptz not null default date_trunc('hour', now()),
  hour_drafts integer not null default 0
);
insert into public.share_usage(singleton) values (true);

create table public.share_albums (
  id uuid primary key,
  token_hash text not null check (token_hash ~ '^[0-9a-f]{64}$'),
  state text not null default 'draft' check (state in ('draft', 'published', 'deleting')),
  dedication text not null,
  reserved_bytes bigint not null check (reserved_bytes between 1 and 20971520),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '24 hours',
  upload_lease_until timestamptz not null default now(),
  published_at timestamptz
);
create index share_albums_cleanup on public.share_albums(expires_at) where state <> 'published';
create table public.share_photos (
  album_id uuid not null references public.share_albums(id) on delete cascade,
  ordinal integer not null check (ordinal between 0 and 49),
  caption text not null,
  size integer not null check (size between 1 and 2097152),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  uploaded boolean not null default false,
  primary key(album_id, ordinal)
);
alter table public.share_usage enable row level security;
alter table public.share_albums enable row level security;
alter table public.share_photos enable row level security;
revoke all on public.share_usage, public.share_albums, public.share_photos from public, anon, authenticated;
grant all on public.share_usage, public.share_albums, public.share_photos to service_role;

insert into storage.buckets(id, name, public, file_size_limit, allowed_mime_types)
values ('shared-albums', 'shared-albums', false, 2097152, array['image/webp']);

create function public.album_create(p_id uuid, p_token_hash text, p_dedication text, p_photos jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  usage public.share_usage;
  item jsonb;
  total bigint;
begin
  if jsonb_typeof(p_photos) <> 'array' or jsonb_array_length(p_photos) not between 1 and 50
     or octet_length(p_dedication) > 16384 then
    raise exception 'INVALID_ALBUM';
  end if;
  for item in select value from jsonb_array_elements(p_photos) loop
    if jsonb_typeof(item->'caption') <> 'string' or octet_length(item->>'caption') > 4096
       or (item->>'size')::integer not between 1 and 2097152
       or not (item->>'sha256' ~ '^[0-9a-f]{64}$') then
      raise exception 'INVALID_ALBUM';
    end if;
  end loop;
  select sum((value->>'size')::bigint) into total from jsonb_array_elements(p_photos);
  if total not between 1 and 20971520 then raise exception 'INVALID_ALBUM'; end if;
  select * into usage from public.share_usage where singleton for update;
  if usage.day_start <> date_trunc('day', now()) then usage.day_start := date_trunc('day', now()); usage.day_bytes := 0; end if;
  if usage.hour_start <> date_trunc('hour', now()) then usage.hour_start := date_trunc('hour', now()); usage.hour_drafts := 0; end if;
  if usage.reserved_bytes + total > 786432000 then raise exception 'STORAGE_FULL'; end if;
  if usage.day_bytes + total > 104857600 then raise exception 'DAILY_LIMIT'; end if;
  if usage.hour_drafts >= 100 then raise exception 'RATE_LIMIT'; end if;
  update public.share_usage set reserved_bytes = usage.reserved_bytes + total,
    day_start = usage.day_start, day_bytes = usage.day_bytes + total,
    hour_start = usage.hour_start, hour_drafts = usage.hour_drafts + 1 where singleton;
  insert into public.share_albums(id, token_hash, dedication, reserved_bytes) values(p_id, p_token_hash, p_dedication, total);
  insert into public.share_photos(album_id, ordinal, caption, size, sha256)
    select p_id, ordinality - 1, value->>'caption', (value->>'size')::integer, value->>'sha256'
    from jsonb_array_elements(p_photos) with ordinality;
end;
$$;

create function public.album_authorize_upload(p_id uuid, p_token_hash text, p_ordinal integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare album public.share_albums; photo public.share_photos;
begin
  select * into album from public.share_albums where id = p_id for update;
  if not found or album.token_hash <> p_token_hash then raise exception 'NOT_FOUND'; end if;
  if album.state <> 'draft' or album.expires_at <= now() then raise exception 'ALBUM_LOCKED'; end if;
  select * into photo from public.share_photos where album_id = p_id and ordinal = p_ordinal;
  if not found then raise exception 'NOT_FOUND'; end if;
  -- Keep cleanup away from an in-flight, bounded upload request.
  update public.share_albums set upload_lease_until = now() + interval '5 minutes' where id = p_id;
  return jsonb_build_object('size', photo.size, 'sha256', photo.sha256, 'uploaded', photo.uploaded);
end;
$$;

create function public.album_uploaded(p_id uuid, p_token_hash text, p_ordinal integer)
returns void language plpgsql security definer set search_path = '' as $$
declare album public.share_albums;
begin
  select * into album from public.share_albums where id = p_id for update;
  if not found or album.token_hash <> p_token_hash then raise exception 'NOT_FOUND'; end if;
  if album.state <> 'draft' then raise exception 'ALBUM_LOCKED'; end if;
  update public.share_photos set uploaded = true where album_id = p_id and ordinal = p_ordinal;
end;
$$;

create function public.album_publish(p_id uuid, p_token_hash text)
returns void language plpgsql security definer set search_path = '' as $$
declare album public.share_albums;
begin
  select * into album from public.share_albums where id = p_id for update;
  if not found or album.token_hash <> p_token_hash then raise exception 'NOT_FOUND'; end if;
  if album.state = 'published' then return; end if;
  if album.state <> 'draft' or album.expires_at <= now() then raise exception 'ALBUM_LOCKED'; end if;
  if exists(select 1 from public.share_photos where album_id = p_id and not uploaded) then raise exception 'UPLOAD_INCOMPLETE'; end if;
  update public.share_albums set state = 'published', published_at = now() where id = p_id;
end;
$$;

create function public.album_cleanup_claim()
returns setof uuid language plpgsql security definer set search_path = '' as $$
begin
  return query update public.share_albums set state = 'deleting'
  where id in (select id from public.share_albums
    where state = 'deleting' or (state = 'draft' and expires_at < now() and upload_lease_until < now())
    order by expires_at limit 20 for update skip locked)
  returning id;
end;
$$;

create function public.album_cleanup_finish(p_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare released bigint;
begin
  -- Same lock order as creation: usage first, then album.
  perform 1 from public.share_usage where singleton for update;
  delete from public.share_albums where id = p_id and state = 'deleting' returning reserved_bytes into released;
  if found then update public.share_usage set reserved_bytes = reserved_bytes - released where singleton; end if;
end;
$$;

revoke all on function public.album_create(uuid,text,text,jsonb), public.album_authorize_upload(uuid,text,integer),
  public.album_uploaded(uuid,text,integer), public.album_publish(uuid,text), public.album_cleanup_claim(),
  public.album_cleanup_finish(uuid) from public, anon, authenticated;
grant execute on function public.album_create(uuid,text,text,jsonb), public.album_authorize_upload(uuid,text,integer),
  public.album_uploaded(uuid,text,integer), public.album_publish(uuid,text), public.album_cleanup_claim(),
  public.album_cleanup_finish(uuid) to service_role;
