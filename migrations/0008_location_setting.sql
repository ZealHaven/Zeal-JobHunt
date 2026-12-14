-- Location used to be hardcoded to Indonesia for every account. It is now a
-- per-account setting (Settings → My location) and a fresh account is asked
-- during `npm run setup`. Existing accounts keep their previous behaviour so
-- an upgrade does not silently change which vacancies they see:
--   * location = 'Indonesia' (the old default),
--   * onsite_cities = 'Makkah, Madinah' (Jakarta is already covered by the
--     country; the old scorer also treated the two Saudi holy cities as open).
-- Both are ordinary settings the user can edit or clear at any time.
INSERT INTO settings (persona_id, key, value)
SELECT p.sub, 'location', 'Indonesia'
FROM personas p
WHERE NOT EXISTS (
  SELECT 1 FROM settings s WHERE s.persona_id = p.sub AND s.key = 'location'
)
ON CONFLICT (persona_id, key) DO NOTHING;

INSERT INTO settings (persona_id, key, value)
SELECT p.sub, 'onsite_cities', 'Makkah, Madinah'
FROM personas p
WHERE NOT EXISTS (
  SELECT 1 FROM settings s WHERE s.persona_id = p.sub AND s.key = 'onsite_cities'
)
ON CONFLICT (persona_id, key) DO NOTHING;
