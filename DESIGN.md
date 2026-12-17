# Gym Tracker — Design Doc

Last updated: 14 December 2026

## Status

- **v1.0.0 — Milestone 1 shipped** (14 Dec 2026): offline logging core. Repo `sgoodwin-cloud/gym-log`, live at `https://sgoodwin-cloud.github.io/gym-log/` once Pages is on.
- **v1.0.1** (17 Dec 2026): fixes from the first gym session. Tab bar and pop-up panels no longer get stranded mid-screen after the keyboard closes; a newly added exercise scrolls into view and flashes; a weight or reps typed into one set fills down to the blank sets below it.
- **v1.1.0** (17 Dec 2026): cardio. New exercise type Cardio with what-to-record options (time + km, time + metres, preset programme + time, time only). Treadmill, Rowing machine and Stairmaster added automatically. Cardio logs one entry per exercise (one `sets` row using `duration_min`, `distance_m`, `preset`), with Easy / Moderate / All out effort. Past Stairmaster presets show as tap-to-pick chips.
- **v1.1.1** (17 Dec 2026): Treadmill also records speed (km/h) and incline (steps of 0.5); stored in `sets.speed_kmh` and `sets.incline`.
- **Pending database change:** `supabase/migrations/20261217_gym_cardio_fields.sql` must be applied before Milestone 2 (Supabase refused connections when it was written).
- Next: Milestone 2 (sync).

## Code layout

No build step. `index.html`, `style.css`, `app.js` (all logic: IndexedDB store mirrored in memory, hash router, screens), `sw.js` (offline cache + update flow), `manifest.webmanifest`, `icons/`. Local records carry `_dirty: 1` and soft deletes (`deleted_at`) so Milestone 2 can push them to Supabase unchanged.

## Purpose

A phone app for logging weights sessions at the gym: what exercises Stuart did, the weights, sets, reps and how hard each one felt. It also keeps standing notes per machine (seat height, pad positions) so every session starts from the same setup. Over time the log feeds a combined weekly progress review (weight and gym together) that spots patterns and progression, and later suggests a consistent routine.

Not in scope for now: cardio tracking, fixed routines/templates (to come later, likely suggested by the review), and multiple gyms (95%+ of sessions are at one gym, so each machine is its own exercise).

## Key constraints

- **Must work fully offline.** Phone signal at the gym is very poor. The app has to open, log a whole session and save it with no connection, then sync when data is available again.
- **Fast one-handed logging.** The app pre-fills each exercise from last time, so most of a session is ticking sets off. Tap targets are large.
- **Single user.** Only Stuart's data. Anyone else who opens the app sees a sign-in screen and nothing more.

## Architecture

- **App:** static web app (HTML/CSS/JS, no build step) hosted on GitHub Pages and installed to the iPhone home screen. Same route as Swipe Snake and Flip 7. A service worker caches the app shell so it opens offline.
- **Local store:** IndexedDB on the phone holds everything. It is the source of truth while in the gym.
- **Sync store:** Supabase project `personal-projects` (eu-west-2, free plan), schema `gym`. The project is shared with any future small apps, and each one gets its own schema.
  - URL: `https://tghcswpjfumozhzkmydj.supabase.co`
  - Client key: publishable key (`sb_publishable_…`). It is safe to ship in the app because Row Level Security restricts every row to its owner.
- **Auth:** Supabase email + password, signed in once on the phone (the session persists). New sign-ups are switched off after Stuart's account exists.
- **Weekly job (one skill, one scheduled task):** a `gym-weekly` skill, run by a weekly scheduled task, holds all the instructions. Every week it reads the `gym` tables through the Supabase connector and refreshes a Google Sheet copy of the data (this run also counts as the activity that stops the free project pausing). It runs on Sunday night so the Sheet is current before Monday's review. It does no analysis. Stuart can also say "update my gym sheet" in any chat.
- **Weekly progress review (from M4):** the existing `weigh-in-review` skill and its Monday ~9am task become one combined weight-and-gym review. It reads weight from the Daily Weigh-In artifact and training from the gym Sheet, writes the weight review to the Weigh-In page as now (with an exercise section), and writes the gym part to `gym.reviews` so the app shows it. No separate gym review task.
- **Google Sheet export:** a one-way copy, rebuilt weekly. Tab `Sets`: one row per logged set (date, exercise, muscle group, set number, weight kg, reps, effort). Tab `Sessions`: one row per session (date, duration, exercises, sets, kg moved). Edits in the Sheet don't flow back to the app.

## Data model (schema `gym`)

All tables have `id` (uuid, generated on the phone so offline records can be created), `user_id` (defaults to the signed-in user), `created_at`, `updated_at` (auto-touched) and `deleted_at` (soft delete, so deletions sync).

| Table | What it holds |
|---|---|
| `exercises` | Library: name, kind (machine / free_weight / cable / bodyweight / cardio / other), `metrics` for cardio, muscle group, **notes** (seat settings etc.), default sets/reps/weight, weight step (default 2.5 kg), archived flag |
| `sessions` | A gym visit: started/ended times, session note |
| `session_exercises` | An exercise within a session: order, **effort** (`easy` = 3+ reps left, `moderate` = 1–2 left, `max` = nothing left), note |
| `sets` | Set number, weight (kg), reps, completed. Cardio uses one row with `duration_min`, `distance_m` (always metres), `speed_kmh`, `incline` and `preset` instead |
| `reviews` | Claude's review: period, markdown summary, structured suggestions (jsonb) |

Weights are in kg.

## Sync design

- Every local change marks the record dirty with its `updated_at`.
- When online (on app open, on `online` event, after finishing a session, and via a manual "Sync" button), the app:
  1. pushes dirty records as upserts in dependency order (exercises → sessions → session_exercises → sets);
  2. pulls rows changed on the server since the last successful pull (this is how reviews arrive);
  3. resolves conflicts by last-writer-wins on `updated_at`. That's fine for a single user on one phone.
- The app always shows sync status: "All synced", "3 changes waiting" or "Offline".
- Nothing is lost if sync fails. Records stay dirty until the server confirms them.

## Screens

1. **Today / Session.** "Start session" opens a session. "Add exercise" shows the library sorted by most-used, with search and muscle-group filters. Each added exercise shows its machine notes and last time's sets, pre-filled. You tick sets, nudge weight/reps with +/- buttons, and tap the effort rating. "Finish session" closes it.
2. **Library.** List and edit exercises, including the standing notes. You can add a new exercise mid-session in two taps.
3. **Exercise detail.** Notes, history table, chart of working weight and volume over time, personal bests, and a progression nudge.
4. **History.** Past sessions by date, opened read-only, with edit allowed.
5. **Reviews.** Latest Claude review and past ones.
6. **Settings.** Sign-in, sync status, export data as JSON (backup).

## Analysis rules (in-app)

- **Progression nudge:** if every set reached the target reps at the same weight in 2 of the last 3 sessions, and effort wasn't `max`, suggest adding one weight step.
- **Neglect hint:** muscle groups not trained in 14+ days.
- **Plateau flag:** same top weight for 4+ sessions. This is shown neutrally, because strength gains are slower while losing weight.

The weekly progress review goes further: patterns across sessions, balance between muscle groups, frequency, and once there's enough history, a suggested routine built from what Stuart already does.

## Milestones

1. **M1: Offline logging core.** App shell plus service worker, install to home screen, IndexedDB, exercise library with notes, start/log/finish a session with last-time pre-fill, effort rating, history list. No sync yet. Usable at the gym from day one.
2. **M2: Sync and Sheet export.** Supabase sign-in, push/pull sync, status indicator. Then the `gym-weekly` skill and weekly scheduled task, refreshing the Google Sheet (and keeping Supabase awake).
3. **M3: Progress views.** Exercise detail charts, personal bests, progression nudge, neglect hints.
4. **M4: Combined weekly progress review (weight + gym).** Extend `weigh-in-review` into one Monday review covering both (merged from the earlier separate gym review and weigh-in link milestones, 17 Dec 2026). Gym section: sessions per week, cardio minutes, progression and plateaus, muscle-group balance, and later a suggested routine. Links between the two: training habit set against weekly weight change; whether main lifts hold or rise while weight falls (holding = losing fat; lifts slipping during fast loss = ease the deficit); strength relative to bodyweight (e.g. leg press kg per kg bodyweight). No cardio calorie estimates. Draw weight–training conclusions only after ~8 weeks of both; say "too early to tell" before then. Plus the Reviews screen in the app.
5. **M5: Gym dashboard.** A Claude artifact dashboard, like the Upper Beeding coaches' dashboard, built from the Google Sheet: trends per exercise, volume and frequency by muscle group, effort over time, plateaus and the review history. Refreshed by a step in the `gym-weekly` skill (no new task). Start once there's enough data to be worth analysing — roughly 6–8 weeks or 15–20 sessions. In-app charts (M3) stay small and glanceable for use at the gym; the dashboard is the big-screen analysis.
6. **Later:** rest timer, routine templates (once reviews suggest one).

## Setup steps (Stuart)

- [x] Create the public GitHub repo `gym-log`.
- [ ] Switch on GitHub Pages (Settings → Pages → Deploy from a branch → main, / root), then Add to Home Screen from Safari.
- [ ] After M2: sign up once from the app, then in Supabase → Authentication → Sign In / Providers, turn off "Allow new users to sign up".
- [ ] If sync errors mention the schema: Supabase → Project Settings → Data API → Exposed schemas, and check that `gym` is listed (it has been added via SQL).

## Gotchas to carry over

- iOS home-screen apps: don't let the page itself scroll. Use a fixed-height app shell with one inner scroller and the tab bar in normal flow; reset any window scroll when the keyboard closes; avoid programmatic focus() in sheets. Otherwise fixed elements get stranded mid-screen.

- iOS home-screen apps have their own storage, separate from Safari. Install first, then sign in from the installed app.
- iOS can clear web-app storage if the app goes unused for weeks. Regular sync plus the JSON export guard against that.
- Bump the service worker cache version on every release, or the phone keeps the old app.
