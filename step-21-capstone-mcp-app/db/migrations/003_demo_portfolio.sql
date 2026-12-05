-- 003: a realistic demo portfolio, for demo companies and tests.
--
--   SELECT seed_demo_portfolio('<org_id>', current_date);
--
-- Two Lahore properties (8 flats and 4 shops), 10 tenants on active leases
-- (2 units empty), six months of rent invoices up to `as_of`, payments for most
-- of them, two tenants in arrears, and four maintenance tickets. Everything is
-- relative to `as_of`, so "this month" and "overdue" are always current.
--
-- Run by the OWNER only (yarn db:seed, the test helpers): stockroom_app can't
-- execute it. It refuses a company that already has properties.

CREATE FUNCTION seed_demo_portfolio(p_org text, as_of date) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  gulberg bigint;
  plaza bigint;
  u record;
  r_id bigint;
  l_id bigint;
  inv_id bigint;
  m integer;
  period date;
  i integer := 0;
  names text[] := ARRAY['Ayesha Khan', 'Bilal Ahmed', 'Sana Tariq', 'Usman Riaz', 'Hina Malik',
                        'Fahad Qureshi', 'Mahnoor Shah', 'Kamran Iqbal', 'Zara Butt', 'Omar Siddiqui'];
BEGIN
  IF p_org = '' OR EXISTS (SELECT 1 FROM properties WHERE org_id = p_org) THEN
    RAISE EXCEPTION 'company % already has properties (or no company given)', p_org;
  END IF;

  INSERT INTO properties (org_id, name, address, city, kind)
    VALUES (p_org, 'Gulberg Heights', '42 Main Boulevard, Gulberg III', 'Lahore', 'residential')
    RETURNING property_id INTO gulberg;
  INSERT INTO properties (org_id, name, address, city, kind)
    VALUES (p_org, 'Mall Road Plaza', '17 The Mall', 'Lahore', 'commercial')
    RETURNING property_id INTO plaza;

  INSERT INTO units (org_id, property_id, label, bedrooms, area_sqft, asking_rent) VALUES
    (p_org, gulberg, 'A-101', 2, 950, 85000), (p_org, gulberg, 'A-102', 2, 950, 85000),
    (p_org, gulberg, 'A-103', 3, 1300, 115000), (p_org, gulberg, 'A-104', 3, 1300, 115000),
    (p_org, gulberg, 'B-201', 2, 1000, 90000), (p_org, gulberg, 'B-202', 3, 1400, 125000),
    (p_org, gulberg, 'B-203', 3, 1400, 125000), (p_org, gulberg, 'B-204', 4, 1800, 160000),
    (p_org, plaza, 'Shop 1', NULL, 400, 150000), (p_org, plaza, 'Shop 2', NULL, 400, 150000),
    (p_org, plaza, 'Shop 3', NULL, 650, 220000), (p_org, plaza, 'Shop 4', NULL, 650, 250000);

  -- Ten leases: every unit but A-104 and Shop 4 (the empty ones).
  FOR u IN
    SELECT unit_id, label, asking_rent FROM units
    WHERE org_id = p_org AND label NOT IN ('A-104', 'Shop 4') ORDER BY unit_id
  LOOP
    i := i + 1;
    INSERT INTO renters (org_id, full_name, email, phone)
      VALUES (p_org, names[i], lower(replace(names[i], ' ', '.')) || '@example.pk', '+92 300 55' || lpad(i::text, 5, '0'))
      RETURNING renter_id INTO r_id;
    INSERT INTO leases (org_id, unit_id, renter_id, start_date, monthly_rent, deposit, due_day, created_by)
      VALUES (p_org, u.unit_id, r_id, (date_trunc('month', as_of) - make_interval(months => 6 + i))::date,
              u.asking_rent, u.asking_rent * 2, 5, 'seed')
      RETURNING lease_id INTO l_id;

    -- Six months of invoices, the oldest first, up to this month.
    FOR m IN REVERSE 5..0 LOOP
      period := (date_trunc('month', as_of) - make_interval(months => m))::date;
      INSERT INTO rent_invoices (org_id, lease_id, period, amount, due_date)
        VALUES (p_org, l_id, period, u.asking_rent, period + 4)
        RETURNING invoice_id INTO inv_id;
      -- Payments: tenant 3 hasn't paid the last two months (arrears); tenant 7
      -- paid half of last month; this month is paid only by those whose rent is
      -- already due and who pay on time (the even ones). Everyone else paid.
      IF (i = 3 AND m <= 1) OR (m = 0 AND (i % 2 = 1 OR as_of < period + 4)) THEN
        CONTINUE;
      END IF;
      INSERT INTO payments (org_id, invoice_id, amount, paid_on, method, reference, recorded_by)
        VALUES (p_org, inv_id, CASE WHEN i = 7 AND m = 1 THEN round(u.asking_rent / 2, 2) ELSE u.asking_rent END,
                LEAST(as_of, period + 2 + (i % 4)), 'bank',
                'DEMO-' || substr(md5(p_org), 1, 6) || '-' || inv_id, 'seed');
    END LOOP;
  END LOOP;

  INSERT INTO maintenance_tickets (org_id, unit_id, title, description, priority, status, opened_by, opened_at, resolved_at, resolution_note)
  SELECT p_org, unit_id, t.title, t.description, t.priority, t.status, 'seed', as_of - t.age,
         CASE WHEN t.status = 'resolved' THEN as_of - t.age + 2 END,
         CASE WHEN t.status = 'resolved' THEN 'Lock replaced; two keys given to the tenant.' END
  FROM (VALUES
    ('A-102', 'Kitchen tap leaking', 'The kitchen tap drips all night and the cabinet below is wet.', 'normal', 'open', 2),
    ('B-202', 'AC not cooling', 'The bedroom split AC blows warm air since Monday.', 'urgent', 'in_progress', 4),
    ('Shop 2', 'Front shutter lock broken', 'The shutter lock is jammed; the shop could not open this morning.', 'urgent', 'resolved', 20),
    ('B-201', 'Bathroom tiles cracked', 'Two floor tiles near the shower are cracked and loose.', 'low', 'open', 9)
  ) AS t(label, title, description, priority, status, age)
  JOIN units ON units.org_id = p_org AND units.label = t.label;
END $$;
REVOKE ALL ON FUNCTION seed_demo_portfolio(text, date) FROM PUBLIC;
