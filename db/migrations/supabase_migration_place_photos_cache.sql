-- ══════════════════════════════════════════════════════════════════════
-- place_photos — durable, shared photo cache (Phase B, DB/storage half).
--
-- WHY: src/utils/usePlacePhotos.js resolves a place's photo via a BILLED
-- Google call (getDetails() ~$0.034, or Street View ~$0.007) EVERY time a
-- place is opened, by EVERY user, on EVERY device — the only cache today
-- is an in-memory Map that dies on reload (see that file's header comment,
-- "Phase A of the photo cost-model fix"). This table is the durable half:
-- once a place's photo bytes are fetched from Google, they are re-hosted
-- in OUR OWN Supabase Storage (bucket `place-photos`, see below) and never
-- re-billed for any user, subject to a 30-day TTL.
--
-- CRITICAL — this does NOT store a Google link. `url` must always be an
-- address under our own Supabase Storage (`*.supabase.co/storage/...`).
-- Storing a raw Google Places getUrl()/PhotoService/lh3.googleusercontent
-- link here would reproduce the incident documented in
-- src/utils/placePhoto.js's isStaleGooglePhoto()/storedRealPhoto() (those
-- links are short-lived SIGNED urls that expire) — a Supabase Storage
-- public URL is NOT flagged as stale by that existing rule, which is
-- exactly why this design was chosen: no change to that trust logic is
-- needed. The write path that downloads Google's bytes and uploads them
-- here is a SEPARATE, later task (a server-side API endpoint) — this
-- migration only creates the place to put them.
--
-- SHAPE: `key` mirrors photoKey() from src/utils/usePlacePhotos.js —
-- `pid:<place_id>` when a Google place_id is known, else rounded
-- coordinates "<lat>,<lng>" (5 decimal places, per that function). This is
-- neutral, non-user-specific place imagery: no PII, no ownership concept,
-- same trust/exposure level as the already-public /gallery and /g/:tripId
-- routes. Reads are open to anon + authenticated; writes are service-role
-- only (this migration adds NO insert/update/delete policy for anon/
-- authenticated — mirrors the pattern in supabase_migration_ai_cost_controls.sql's
-- `ai_errors` table, which also has no public SELECT/write policy and is
-- touched only via the service-role key from a Vercel function).
--
-- TTL: 30 days, auto-refreshing (owner's explicit decision, Google Maps
-- Platform ToS §3.2.3 — Place/Street View imagery bytes should not be
-- cached indefinitely, unlike Place IDs). This migration does not enforce
-- the TTL itself (no cron/pg_cron here); `refreshed_at` + its index exist
-- so the follow-up API endpoint can cheaply decide "older than 30 days ->
-- treat as needing refresh, re-fetch and upsert" rather than serving a
-- stale row forever. Enforcing the cutoff is READ-time application logic
-- in that follow-up endpoint, not a DB constraint.
--
-- DEPENDS ON: nothing beyond a bare Supabase project — this is a new,
-- freestanding table with no foreign keys into trips/places_inbox/users
-- (a photo is identified by place_id/coords only, never by who requested
-- it). It does not require any other migration in this repo to have run.
--
-- ⚠️ ASSUMPTION ABOUT PRODUCTION STATE: this migration assumes place_photos
-- does NOT already exist in the live Supabase project (there is no
-- migration-tracking table in this repo — see db/migrations/README.md —
-- so that is not verified here). It is written idempotently (create-if-
-- not-exists, drop-then-create for policies) so it is safe to run even if
-- some or all of it already applied.
--
-- HOW TO RUN: Supabase Dashboard → SQL Editor → paste this whole file →
-- Run. Idempotent — safe to re-run.
-- ══════════════════════════════════════════════════════════════════════

create table if not exists public.place_photos (
  key           text primary key,                 -- pid:<place_id> or "<lat>,<lng>" — see usePlacePhotos.js photoKey()
  place_id      text,
  lat           double precision,
  lng           double precision,
  url           text not null,                     -- Supabase Storage public URL ONLY — never a Google link (see header)
  source        text,                               -- "places" | "streetview"
  bytes         int,
  refreshed_at  timestamptz not null default now(), -- bumped on every re-fetch; TTL sweeps/refresh checks read this
  created_at    timestamptz not null default now()
);

-- Speeds up "which cached rows are older than the 30-day TTL" lookups
-- (the follow-up API endpoint's refresh check), and any future sweep job.
create index if not exists place_photos_refreshed_at_idx
  on public.place_photos (refreshed_at);

alter table public.place_photos enable row level security;

-- Public, read-only: same trust level as the already-public gallery routes.
-- Neutral place imagery, no PII, no per-user scoping.
drop policy if exists "place_photos: public select" on public.place_photos;
create policy "place_photos: public select"
  on public.place_photos for select
  to anon, authenticated
  using (true);

-- Intentionally NO insert/update/delete policy for anon or authenticated.
-- Writes happen only via the service-role key from a server-side endpoint
-- (the follow-up task), which bypasses RLS entirely — matching the
-- write pattern already used for `ai_errors` (no public write policy) and
-- api/admin/overview.js / api/ai-errors-digest.js (service-role reads/writes).
