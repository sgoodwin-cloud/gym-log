# Gym Log — notes for Claude

Read DESIGN.md first: it holds the spec, data model, milestones and status. Keep it updated when anything ships or a decision changes.

- Plain HTML/CSS/JS, no build step, hosted on GitHub Pages from `main` (root). All paths must stay relative (the site lives under `/gym-log/`).
- On every release: bump `APP_VERSION` in app.js and `CACHE` in sw.js to the same version, or installed phones keep the old app.
- Must work fully offline. Never make the UI wait on the network.
- Local records keep the Supabase column names (schema `gym` in the `personal-projects` project) plus `_dirty`; deletes are soft (`deleted_at`).
- UK spelling, kg. Test at a 390×844 phone viewport before pushing.
