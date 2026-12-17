-- Applied 17 Dec 2026. Makes the gym tables safe for phone sync.
-- updated_at = when the record was last edited (set by the phone, used for last-writer-wins).
-- synced_at  = when the server last received it (set here, used by the phone as its pull cursor).
create or replace function gym.sync_stamp()
returns trigger language plpgsql set search_path to '' as $$
begin
  if tg_op = 'UPDATE' then
    -- An older edit never overwrites a newer one: skip the write.
    if new.updated_at < old.updated_at then return null; end if;
    -- Writes that don't set updated_at themselves (e.g. Claude editing a row by SQL) count as an edit now.
    if new.updated_at is not distinct from old.updated_at then new.updated_at = now(); end if;
  end if;
  if new.updated_at is null then new.updated_at = now(); end if;
  new.synced_at = now();
  return new;
end; $$;

do $$
declare t text;
begin
  foreach t in array array['exercises','sessions','session_exercises','sets','reviews'] loop
    execute format('alter table gym.%I add column if not exists synced_at timestamptz not null default now()', t);
    execute format('drop trigger if exists touch_%s on gym.%I', t, t);
    execute format('drop trigger if exists sync_stamp_%s on gym.%I', t, t);
    execute format('create trigger sync_stamp_%s before insert or update on gym.%I for each row execute function gym.sync_stamp()', t, t);
    execute format('create index if not exists %I on gym.%I (user_id, synced_at)', t || '_user_synced_idx', t);
  end loop;
end $$;

drop function if exists gym.touch_updated_at();
