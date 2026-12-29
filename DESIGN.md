# Gym Tracker — Design Doc

Last updated: 29 December 2026 (v1.4.1, sleeping database)

## Status

- **v1.0.0 — Milestone 1 shipped** (14 Dec 2026): offline logging core. Repo `sgoodwin-cloud/gym-log`, live at `https://sgoodwin-cloud.github.io/gym-log/` once Pages is on.
- **v1.0.1** (17 Dec 2026): fixes from the first gym session. Tab bar and pop-up panels no longer get stranded mid-screen after the keyboard closes; a newly added exercise scrolls into view and flashes; a weight or reps typed into one set fills down to the blank sets below it.
- **v1.1.0** (17 Dec 2026): cardio. New exercise type Cardio with what-to-record options (time + km, time + metres, preset programme + time, time only). Treadmill, Rowing machine and Stairmaster added automatically. Cardio logs one entry per exercise (one `sets` row using `duration_min`, `distance_m`, `preset`), with Easy / Moderate / All out effort. Past Stairmaster presets show as tap-to-pick chips.
- **v1.1.1** (17 Dec 2026): Treadmill also records speed (km/h) and incline (steps of 0.5); stored in `sets.speed_kmh` and `sets.incline`.
- **v1.2.0** (17 Dec 2026): Milestone 2, part 1: Supabase sync. Sign in on the More tab; changes push and pull in the background; status shows on the Session tab and More tab. Both 17 Dec migrations are applied (cardio fields; sync timestamps).
- **Milestone 2 complete** (17 Dec 2026): first real sync from the phone worked and everything is in Supabase. The Gym Log Google Sheet exists (tabs `Sets` and `Sessions`, filled with the first session), the `gym-weekly` skill holds the export steps, and the "Weekly gym sheet update" scheduled task runs it on Sundays at 21:39 UK time, in the cloud (first run 20 Dec 2026). No app change, so the app stays at v1.2.0.
- **v1.2.1** (18 Dec 2026): new look, "Ember", chosen from six directions built on Sanzo Wada palettes (combination 166: Grenadine Pink #f48067, Naples Yellow #fbe6a0, Deep Slate Green #112f2c). Dark theme for evening sessions: surfaces are tuned shades of the deep green (bg #0c2421, panel #123430, panel2 #1b4540), coral is the accent, Naples Yellow is the highlight (notes, banners), sync OK is green so it never reads like an error. New coral barbell icons; theme colour updated. No behaviour changes.
- **v1.3.0** (18 Dec 2026): Milestone 3, progress views. Exercise screen: a small chart of the last 12 sessions (top weight as a line with kg moved as faint bars; best reps for bodyweight; distance or time for cardio), the progression nudge and a neutral plateau line. Session cards: "Ready to go up" with a Use button that moves the unticked sets at the old top weight up one step (back-off sets stay), and a "New best" badge plus toast when a ticked set beats your previous best. Add exercise sheet: a "Not trained lately" filter. Neglect hints leave out Cardio and archived exercises. All worked out from the phone's own data each time a screen draws: nothing stored, no schema change, sync untouched.
- **v1.3.1** (18 Dec 2026): "Check for update" no longer says you're up to date when it can't be sure. GitHub Pages can serve the old `sw.js` for up to 10 minutes after a release, so when the normal check finds nothing the app fetches a fresh copy (`sw.js?check=…`, the query string skips that cache) and compares versions: "v1.3.1 is out but hasn't reached your phone yet", "You're on the latest version (v…)", or an offline message. About text updated. `tests/update_test.py` covers it with the service worker running.
- **v1.4.0** (20 Dec 2026): Milestone 4, app side. A "This week's review" card on the Session tab (headline, status, "New" until opened) opens a Weekly reviews screen: the latest review in full (status, sessions / cardio minutes / sets, the write-up, this week's action, lifts, a weight line, weight and training together) and earlier weeks below. Also linked from the More tab. Reviews arrive by the normal pull and are read-only on the phone. `tests/review_test.py` covers it offline.
- Milestone 4, review side: the `weigh-in-review` skill gains the gym section (reads `gym` straight from Supabase, writes one `gym.reviews` row a week, and adds an exercise section to the Weigh-In page). The Monday 08:40 task is unchanged and runs it.
- **v1.4.1** (29 Dec 2026): copes with the free database being asleep. A sync that can't reach the server stops at once and retries by itself (after 5, 15, 30 and 60 seconds while the app is open). `keep-awake.yml` checks the live app, sign-in and database four times a day and opens a GitHub issue if they don't answer.
- Next: use it at the gym; the first combined review lands on the first Monday after the skill change is saved. Milestone 5 (gym dashboard) after 6–8 weeks of data.

## Code layout

No build step. `index.html`, `style.css`, `app.js` (all logic: IndexedDB store mirrored in memory, sync, hash router, screens), `sw.js` (offline cache + update flow), `manifest.webmanifest`, `icons/`. Local records carry `_dirty: 1` and soft deletes (`deleted_at`). `tests/sync_test.py` runs the app in headless Chrome at 390×844 against a mock Supabase that follows the live database's rules (`python3 tests/sync_test.py <repo dir> <screenshot dir>`). `tests/progress_test.py` loads a few weeks of history offline and checks the Milestone 3 charts, bests, nudge, plateau and neglect rules (same arguments). `tests/review_test.py` merges review rows as a pull would and checks the review card and screen offline. `tests/update_test.py` checks Check for update. Progress logic lives in the "Progress (Milestone 3)" block of app.js; review display in the "Reviews (Milestone 4)" block.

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
- **Auth:** Supabase email + password, signed in once on the More tab (the session persists and refreshes itself). Stuart's user is created in the Supabase dashboard and public sign-ups are off, so the app has no sign-up screen. Signing in is optional: the app works fully without it, and anyone else opening the URL only gets their own empty, unsynced copy on their own phone.
- **Weekly job (one skill, one scheduled task):** a `gym-weekly` skill, run by a weekly scheduled task, holds all the instructions. Every week it reads the `gym` tables through the Supabase connector and refreshes a Google Sheet copy of the data (it does not keep the project awake or wake it: `keep-awake.yml` does that, and the scheduled task's prompt has a wake-up step in case it is asleep anyway). It runs on Sunday night so the Sheet is current before Monday's review. It does no analysis. Stuart can also say "update my gym sheet" in any chat.
- **Weekly progress review (from M4):** the existing `weigh-in-review` skill and its Monday 08:40 task are one combined weight-and-gym review. It reads weight from the Daily Weigh-In artifact and training straight from Supabase (schema `gym`, read-only SELECTs), writes the weight review to the Weigh-In page as before (now with an exercise section), and writes the gym part to `gym.reviews` so the app shows it. It does not depend on the Sheet. No separate gym review task.
- **Google Sheet export:** a one-way copy, rebuilt weekly (spreadsheet id `1ofJ3qY_2WgOUB6Pzmqb3C7WheA6T-_dNrMF1-rzI_HQ`). Tab `Sets` (A:M): one row per completed set of a finished session (date, exercise, type, muscle group, set, weight kg, reps, effort, duration min, distance m, preset, speed km/h, incline). Tab `Sessions` (A:F): one row per finished session (date, start, duration min, exercises, sets, weight moved kg; cardio is left out of weight moved). Soft-deleted rows are excluded. Edits in the Sheet don't flow back to the app. The exact queries live in the `gym-weekly` skill, which is the only place the steps are kept.

## Data model (schema `gym`)

All tables have `id` (uuid, generated on the phone so offline records can be created), `user_id` (defaults to the signed-in user), `created_at`, `updated_at` (auto-touched) and `deleted_at` (soft delete, so deletions sync).

| Table | What it holds |
|---|---|
| `exercises` | Library: name, kind (machine / free_weight / cable / bodyweight / cardio / other), `metrics` for cardio, muscle group, **notes** (seat settings etc.), default sets/reps/weight, weight step (default 2.5 kg), archived flag |
| `sessions` | A gym visit: started/ended times, session note |
| `session_exercises` | An exercise within a session: order, **effort** (`easy` = 3+ reps left, `moderate` = 1–2 left, `max` = nothing left), note |
| `sets` | Set number, weight (kg), reps, completed. Cardio uses one row with `duration_min`, `distance_m` (always metres), `speed_kmh`, `incline` and `preset` instead |
| `reviews` | Claude's weekly review: period, markdown summary, structured parts (jsonb). Written only by the review skill; read-only on the phone. See "Review rows" below |

Weights are in kg.

## Review rows (the contract between the skill and the app)

- One row per week reviewed: `period_start` = the Monday, `period_end` = the Sunday of the week just ended. If a live row for that `period_start` exists, the skill updates it; otherwise it inserts one with `user_id` set to Stuart's (the SQL connector has no signed-in user, so the default `auth.uid()` would be empty). The sync trigger stamps `synced_at` and treats the write as an edit now, so the phone pulls it.
- `summary_md`: 2–3 short paragraphs, under about 150 words. The app renders only paragraphs, `- ` bullets and `**bold**`; everything else shows as plain text.
- `suggestions` (jsonb), every field optional:
  - `status`: `building` (lifts rising or habit growing), `steady`, `slipping`, `quiet` (fewer than 2 sessions), `early` (not enough history to judge).
  - `headline`: under 12 words. `action`: one sentence for this week.
  - `stats`: `{sessions, cardio_min, sets}` for the week reviewed.
  - `lifts`: up to 5 `{name, note}`, such as `{"name": "Leg press", "note": "100 kg, up 5"}`.
  - `weight`: `{status, trend, change}` copied from the weigh-in review (status uses its words: ahead, ontrack, behind, reassess, paused).
  - `links`: one or two sentences on weight and training together; "Too early to tell" until about 8 weeks of both.
- The phone never pushes reviews (not in the push order, never marked dirty), so Claude's rows are never overwritten from a phone.

## Sync design

- Every local change marks the record dirty and sets `updated_at` (the edit time, always moving forward).
- Two timestamps on every server row: `updated_at` is the edit time from the phone and decides last-writer-wins; `synced_at` is stamped by the server (trigger `gym.sync_stamp`) whenever it receives a row, and is the phone's pull cursor. The trigger also skips any write older than the stored row, and treats a write that doesn't set `updated_at` itself (e.g. Claude editing by SQL) as an edit now.
- Sync runs on app open, when signal returns, when the app comes back to the front (if anything is waiting or it's been 5 minutes), 20 s after edits go quiet, after finishing a session, and from "Sync now" on the More tab. With no signal it does nothing and costs nothing.
  1. Push dirty records as upserts, parents first (exercises → sessions → session_exercises → sets), 200 per request. A record turns clean only if the server confirmed that exact edit. If the server already had a newer edit, the phone fetches and takes it. If a batch is rejected, its records are retried one by one so one bad record can't block the rest; failures stay dirty and the status says so.
  2. Pull each table's rows with `synced_at` after that table's cursor (looking back 2 minutes so nothing committed late is missed), 1,000 per page. Newer `updated_at` wins; pulled timestamps are normalised to the phone's ISO format.
  3. After a pull, duplicate exercise names are tidied: a copy that has never been used is soft-deleted (a fresh install adds starter machines before its first pull).
- Cursors live in IndexedDB beside the data, so if iOS clears storage they go too, and signing in again pulls everything back.
- Status: "All synced", "N changes waiting", "Offline", "Syncing…", "Sync problem" or "Not syncing", on the Session tab and in full on the More tab, plus a dot on the More tab when something is waiting or wrong.
- Answers of 502–504 and 520 or above mean the server is away (the free database sleeps when idle), so they count as a lost connection, not as rejected records: the sync stops, then retries after 5, 15, 30 and 60 seconds while the app is open. A sleeping database never signs the phone out.
- Nothing is lost if sync fails. Records stay dirty until the server confirms them.

## Screens

1. **Today / Session.** "Start session" opens a session. "Add exercise" shows the library sorted by most-used, with search and muscle-group filters. Each added exercise shows its machine notes and last time's sets, pre-filled. You tick sets, nudge weight/reps with +/- buttons, and tap the effort rating. "Finish session" closes it.
2. **Library.** List and edit exercises, including the standing notes. You can add a new exercise mid-session in two taps.
3. **Exercise detail.** Notes, history table, chart of working weight and volume over time, personal bests, and a progression nudge.
4. **History.** Past sessions by date, opened read-only, with edit allowed.
5. **Reviews.** Latest Claude review and past ones.
6. **Settings.** Sign-in, sync status, export data as JSON (backup).

## Analysis rules (in-app)

- **Progression nudge:** judged on the top weight only. If every set at the latest top weight reached the target reps (the exercise's default reps) in 2 of the last 3 sessions, and effort wasn't `max`, suggest adding one weight step (the exercise's weight step). Lighter back-off sets are ignored. Shown on the exercise screen and, in an active session, on the card until you tick a set above the old top weight.
- **Personal best:** the heaviest completed set, with the most reps at that weight breaking ties. A ticked set that beats the best from earlier sessions gets a "New best" badge; nothing shows on an exercise's first session.
- **Neglect hint:** muscle groups not trained in 14+ days, leaving out Cardio and archived exercises. Shown on the Session tab and as a "Not trained lately" filter in Add exercise.
- **Plateau flag:** same top weight for 4+ sessions in a row. This is shown neutrally, because strength gains are slower while losing weight, and only when no nudge is showing.

The weekly progress review goes further: patterns across sessions, balance between muscle groups, frequency, and once there's enough history, a suggested routine built from what Stuart already does.

## Milestones

1. **M1: Offline logging core.** App shell plus service worker, install to home screen, IndexedDB, exercise library with notes, start/log/finish a session with last-time pre-fill, effort rating, history list. No sync yet. Usable at the gym from day one.
2. **M2: Sync and Sheet export.** Supabase sign-in, push/pull sync, status indicator. Then the `gym-weekly` skill and weekly scheduled task, refreshing the Google Sheet (it was also meant to keep Supabase awake, which it couldn't: see 29 Dec in the decisions).
3. **M3: Progress views.** Exercise detail charts, personal bests, progression nudge, neglect hints. Done in v1.3.0.
4. **M4: Combined weekly progress review (weight + gym).** Extend `weigh-in-review` into one Monday review covering both (merged from the earlier separate gym review and weigh-in link milestones, 17 Dec 2026). Gym section: sessions per week, cardio minutes, progression and plateaus, muscle-group balance, and later a suggested routine. Links between the two: training habit set against weekly weight change; whether main lifts hold or rise while weight falls (holding = losing fat; lifts slipping during fast loss = ease the deficit); strength relative to bodyweight (e.g. leg press kg per kg bodyweight). No cardio calorie estimates. Draw weight–training conclusions only after ~8 weeks of both; say "too early to tell" before then. Plus the Reviews screen in the app.
5. **M5: Gym dashboard.** A Claude artifact dashboard, like the Upper Beeding coaches' dashboard, built from the Google Sheet: trends per exercise, volume and frequency by muscle group, effort over time, plateaus and the review history. Refreshed by a step in the `gym-weekly` skill (no new task). Start once there's enough data to be worth analysing — roughly 6–8 weeks or 15–20 sessions. In-app charts (M3) stay small and glanceable for use at the gym; the dashboard is the big-screen analysis.
6. **Later:** rest timer, routine templates (once reviews suggest one).

## Setup steps (Stuart)

- [x] Create the public GitHub repo `gym-log`.
- [x] Switch on GitHub Pages (Settings → Pages → Deploy from a branch → main, / root), then Add to Home Screen from Safari.
- [x] Supabase → Authentication → Users → Add user → Create new user, with "Auto Confirm User" ticked.
- [x] Supabase → Authentication → Sign In / Providers: turn off "Allow new users to sign up".
- [x] Supabase → Project Settings → Data API: check `gym` is in Exposed schemas (sync says "Supabase isn't sharing the gym tables yet" if not).
- [x] Update the app, then sign in on the More tab.
- [ ] Save the `gym-weekly` skill from the card in the chat that built it (the scheduled task needs it).

## Decisions log

- 17 Dec 2026: Pull by a server-stamped `synced_at`, decide conflicts by the phone's `updated_at`. The original "touch" trigger overwrote the phone's edit time with the server's, which breaks last-writer-wins.
  - Lesson (in playbook): In offline-first sync, keep two timestamps: the client's edit time decides conflicts, and a server-stamped received time is the pull cursor. Never let a server trigger overwrite the client's edit time.
- 17 Dec 2026: No sign-up screen. Stuart's user is made in the Supabase dashboard (auto-confirmed) and public sign-ups are off. Simpler and safer than a sign-up flow with email confirmation for a one-person app.
- 17 Dec 2026: Sign-in is optional, not a gate: the app works fully without it, and data is per phone, so nobody else sees Stuart's logs.
- 17 Dec 2026: After a pull, tidy duplicate exercise names, soft-deleting unused copies.
  - Lesson (in playbook): Starter data that an app seeds on a fresh install will duplicate the user's synced data once they sign in. Seed by name and tidy unused duplicates after the first pull.
- 17 Dec 2026: The Sheet is rebuilt by writing the new rows first and clearing leftover rows afterwards, not clear-then-write, and the export reads only finished sessions and completed sets.
  - Lesson (in playbook): When a scheduled job rebuilds an export, write the new data first and clear the leftover rows after, so a failed run leaves the old copy rather than an empty one.
- 17 Dec 2026: One skill holds the export steps; the scheduled task only points at it.
- 18 Dec 2026: The progression nudge judges the top weight only, not every set. Stuart often drops the weight after a heavy first set (leg press 100, 80, 80), and the stricter rule would never fire for those exercises.
- 18 Dec 2026: Progress views are worked out from local data each time and never stored, so Milestone 3 needed no schema change and nothing new to sync.
- 18 Dec 2026: Charts are hand-drawn SVG, not a chart library, to keep the no-build, fully offline app small.
  - Lesson (in playbook): In browser tests that seed IndexedDB and then reload, wait for the writes to commit first; a reload straight after the last write silently drops it and makes the app look broken.
- 18 Dec 2026: The update check compares against a fresh copy of `sw.js` rather than trusting the browser's update check alone.
  - Lesson (in playbook): GitHub Pages caches files for up to 10 minutes, so a service worker update check can find nothing just after a release. Make "Check for update" compare against a cache-busted copy and say when a new version exists but hasn't arrived, instead of claiming the app is up to date.
- 20 Dec 2026: The Monday review reads gym data straight from Supabase, not the Google Sheet. Fresher, no dependency on Sunday night's export having run, and it writes to Supabase anyway. The Sheet stays as Stuart's copy and the source for the M5 dashboard.
  - Lesson (in playbook): A scheduled analysis should read the source of truth, not an export made by another scheduled job, so one job failing can't silently feed stale data to the next.
- 20 Dec 2026: Reviews are one row per week, written by the skill and read-only on the phone. The review card sits on the Session tab rather than a new tab; the Reviews screen is reached from it and from More.
  - Lesson (in playbook): Data a server-side job writes for the app to display should be pull-only on the device (never in the push queue), so a stale phone copy can never overwrite it.
- 29 Dec 2026: The weekly tasks can't keep the database awake. It went to sleep between 20 and 27 Dec, so the Sunday Sheet update and Monday's gym review both failed. SQL through the Supabase connector doesn't wake a sleeping project; it fails with "password authentication failed" (28P01), which looks like a wrong password. A web request to the project wakes it, so a GitHub workflow now makes one four times a day.
  - Lesson: On Supabase's free plan, error 28P01 from the connector can just mean the project is asleep. Keep it awake with real API requests, not connector SQL.

## Gotchas to carry over

- iOS home-screen apps: don't let the page itself scroll. Use a fixed-height app shell with one inner scroller and the tab bar in normal flow; reset any window scroll when the keyboard closes; avoid programmatic focus() in sheets. Otherwise fixed elements get stranded mid-screen.

- iOS home-screen apps have their own storage, separate from Safari. Install first, then sign in from the installed app.
- iOS can clear web-app storage if the app goes unused for weeks. Regular sync plus the JSON export guard against that.
- Bump the service worker cache version on every release, or the phone keeps the old app.
