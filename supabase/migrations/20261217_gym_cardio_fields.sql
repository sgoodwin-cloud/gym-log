-- NOT YET APPLIED: Supabase refused connections on 17 Dec 2026. Apply before starting Milestone 2 (sync).
alter table gym.exercises drop constraint if exists exercises_kind_check;
alter table gym.exercises add constraint exercises_kind_check check (kind in ('machine','free_weight','cable','bodyweight','cardio','other'));
alter table gym.exercises add column if not exists metrics text[]; -- cardio: any of 'time','distance_km','distance_m','speed','incline','preset'
alter table gym.sets add column if not exists duration_min numeric(6,2);
alter table gym.sets add column if not exists distance_m numeric(9,1);
alter table gym.sets add column if not exists preset text;
alter table gym.sets add column if not exists speed_kmh numeric(4,1);
alter table gym.sets add column if not exists incline numeric(4,1);
comment on column gym.sets.preset is 'Cardio machine programme name, e.g. a Stairmaster preset';
