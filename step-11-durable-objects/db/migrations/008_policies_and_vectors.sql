-- 008: search by meaning with pgvector, inside the same database and the same rules.
--
-- An embeddings model turns text into 1,024 numbers (bge-m3 on Workers AI), so
-- that texts with similar meaning get similar numbers. pgvector stores those
-- numbers in a vector(1024) column and finds the nearest ones by cosine
-- distance (<=>). No separate vector database: passages live in Postgres next
-- to the orders, with the company in every key and forced row-level security,
-- so search by meaning adds no new way for one company to see another's text.
--
-- Like every migration, this runs on EVERY tenant database (yarn db:migrate:all).

CREATE EXTENSION IF NOT EXISTS vector;

-- One row per document a company has loaded (its discount rules, returns
-- policy, credit terms...). embedding_model records which model made the
-- passages' vectors: a question is only ever compared with passages embedded
-- by the SAME model, because vectors from two models don't share a meaning.
CREATE TABLE policy_documents (
  org_id           text        NOT NULL CHECK (org_id <> ''),
  document_id      text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,59}$'),
  title            text        NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 120),
  embedding_model  text        NOT NULL CHECK (embedding_model <> ''),
  passage_count    integer     NOT NULL CHECK (passage_count > 0),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       text        NOT NULL,
  PRIMARY KEY (org_id, document_id)
);

-- One row per passage: one rule, with the line it starts on, so every answer
-- can cite "discounts, line 4". The company is in the key and in the foreign
-- key, so a passage can't belong to another company's document.
CREATE TABLE policy_passages (
  org_id       text         NOT NULL CHECK (org_id <> ''),
  document_id  text         NOT NULL,
  line         integer      NOT NULL CHECK (line > 0),
  content      text         NOT NULL CHECK (length(content) BETWEEN 1 AND 2000),
  embedding    vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Products get a stock code (SKU), a description written for people, and the
-- description's embedding, so find_products can search by meaning ("something
-- to keep cold") and by words (an exact code such as BEV-GRT-100).
ALTER TABLE products
  ADD COLUMN sku                    text CHECK (sku ~ '^[A-Z]{3}-[A-Z]{3}-[0-9A-Z]{1,6}$'),
  ADD COLUMN description            text CHECK (length(description) BETWEEN 1 AND 1000),
  ADD COLUMN description_embedding  vector(1024),
  ADD COLUMN embedding_model        text,
  ADD CONSTRAINT products_org_sku_key UNIQUE (org_id, sku),
  -- An embedding is meaningless without the model that made it.
  ADD CONSTRAINT products_embedding_model_check
    CHECK ((description_embedding IS NULL) = (embedding_model IS NULL));

-- The catalog's codes and descriptions, for every company that already has
-- these products (the demo company, and any copied from it). Embeddings come
-- later, from `yarn embed`, because SQL can't call the model.
UPDATE products AS p
SET sku = v.sku, description = v.description
FROM (VALUES
  ('Basmati Rice 5kg', 'PNT-RIC-5', 'Long-grain aged basmati rice in a 5 kg bag, for biryani and pulao. Store dry and sealed.'),
  ('Cooking Oil 3L', 'PNT-OIL-3', 'Refined canola cooking oil in a 3 litre bottle, for frying and everyday cooking.'),
  ('Chakki Atta 10kg', 'PNT-ATA-10', 'Stone-ground whole wheat flour in a 10 kg bag, for roti, chapati and paratha.'),
  ('Red Lentils 1kg', 'PNT-LEN-1', 'Split red lentils (masoor daal), 1 kg. Cook quickly without soaking.'),
  ('Black Tea 900g', 'BEV-BLT-900', 'Strong black tea granules, 900 g pack, for doodh patti and karak chai.'),
  ('Green Tea 100g', 'BEV-GRT-100', 'Loose green tea leaves, 100 g, a light caffeinated drink often served after meals.'),
  ('Mango Juice 1L', 'BEV-MNG-1', 'Mango fruit drink in a 1 litre carton. Serve chilled; refrigerate after opening.'),
  ('Mineral Water 1.5L x6', 'BEV-WTR-6', 'Six 1.5 litre bottles of still mineral drinking water.'),
  ('Salted Crisps 150g', 'SNK-CRS-150', 'Salted potato chips, 150 g sharing bag.'),
  ('Chocolate Biscuits 12pk', 'SNK-BSC-12', 'Twelve packs of chocolate cream sandwich biscuits, for lunch boxes and tea time.'),
  ('Roasted Peanuts 500g', 'SNK-PNT-500', 'Salted roasted peanuts, 500 g. Contains nuts: not for customers with a nut allergy.'),
  ('UHT Milk 1L x12', 'DRY-MLK-12', 'Twelve 1 litre cartons of long-life UHT milk. No refrigeration needed until opened.'),
  ('Plain Yogurt 1kg', 'DRY-YOG-1', 'Fresh plain yogurt (dahi), 1 kg tub. Perishable: keep refrigerated at 2 to 6 °C in the cold chain.'),
  ('Cheddar Cheese 400g', 'DRY-CHD-400', 'Mature cheddar cheese block, 400 g. Keep chilled in a refrigerator below 5 °C.'),
  ('Laundry Powder 2kg', 'HSH-LDP-2', 'Washing powder detergent for clothes, 2 kg box, for machine and hand wash.'),
  ('Dishwashing Liquid 1L', 'HSH-DSH-1', 'Lemon dishwashing liquid, 1 litre, cuts grease on pots and plates.'),
  ('Toilet Rolls 12pk', 'HSH-TLT-12', 'Twelve rolls of soft two-ply toilet tissue.'),
  ('Bath Soap 4pk', 'PRC-SOP-4', 'Four bars of moisturising bath soap.'),
  ('Shampoo 400ml', 'PRC-SHM-400', 'Anti-dandruff hair shampoo, 400 ml bottle.'),
  ('Toothpaste 150g', 'PRC-TTH-150', 'Fluoride toothpaste for strong teeth and fresh breath, 150 g tube.')
) AS v(name, sku, description)
WHERE p.name = v.name;

-- The same isolation as every other company table (migrations 006 and 007).
DO $$
DECLARE
  company_table text;
BEGIN
  FOREACH company_table IN ARRAY ARRAY['public.policy_documents', 'public.policy_passages']
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', company_table);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', company_table);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL TO stockroom_app '
      'USING (org_id = current_setting(''app.tenant_id'', true)) '
      'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      company_table
    );
  END LOOP;
END
$$;

-- What the Worker may do: search (SELECT), and let an admin replace a
-- document (add_policy_document deletes the old version, its passages go with
-- it by cascade, then inserts the new one). It may not change products: their
-- embeddings are written by `yarn embed`, as the owner.
GRANT SELECT, INSERT, DELETE ON policy_documents, policy_passages TO stockroom_app;
REVOKE TRUNCATE ON policy_documents, policy_passages FROM CURRENT_USER;
