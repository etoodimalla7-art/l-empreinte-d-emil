-- ============================================================================
-- L'EMPREINTE D'EMIL — Complete Additive Dual-Sync & Business Schema Migration
-- Target: Active Supabase PostgreSQL Project (verify SUPABASE_URL before applying)
--
-- NON-DESTRUCTIVE GUARANTEES:
-- - Strictly additive: uses IF NOT EXISTS / ADD COLUMN IF NOT EXISTS / DO blocks.
-- - NEVER drops, truncates, or overwrites existing rows in products, lookbook,
--   reviews, store_data, orders, or promo_* tables.
-- - Safe to re-run multiple times (idempotent).
-- ============================================================================

-- 0. Migration history ledger
CREATE TABLE IF NOT EXISTS public.migration_history (
  id TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  checksum TEXT,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 1. Key-value store_data (ensure base + additive sync metadata columns)
CREATE TABLE IF NOT EXISTS public.store_data (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.store_data ADD COLUMN IF NOT EXISTS version BIGINT NOT NULL DEFAULT 1;
ALTER TABLE public.store_data ADD COLUMN IF NOT EXISTS updated_by TEXT DEFAULT 'system';
ALTER TABLE public.store_data ADD COLUMN IF NOT EXISTS sync_source TEXT DEFAULT 'backend';
ALTER TABLE public.store_data ADD COLUMN IF NOT EXISTS sync_op_id TEXT;
ALTER TABLE public.store_data ADD COLUMN IF NOT EXISTS content_hash TEXT;

-- 2. Products catalog (additive columns onto pre-existing public.products)
CREATE TABLE IF NOT EXISTS public.products (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT 'Sans titre',
  title_fr TEXT,
  title_en TEXT,
  description TEXT,
  description_fr TEXT,
  description_en TEXT,
  name_fr TEXT,
  name_en TEXT,
  price INTEGER NOT NULL DEFAULT 0 CHECK (price >= 0),
  stock INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
  category_id TEXT DEFAULT 'uncategorized',
  product_type TEXT DEFAULT 'single',
  type TEXT DEFAULT 'single',
  is_bundle BOOLEAN NOT NULL DEFAULT FALSE,
  volume TEXT,
  volumes JSONB NOT NULL DEFAULT '[]'::jsonb,
  variants JSONB NOT NULL DEFAULT '[]'::jsonb,
  options JSONB NOT NULL DEFAULT '[]'::jsonb,
  sizes JSONB NOT NULL DEFAULT '[]'::jsonb,
  colors JSONB NOT NULL DEFAULT '[]'::jsonb,
  bundle_items JSONB NOT NULL DEFAULT '[]'::jsonb,
  images JSONB NOT NULL DEFAULT '[]'::jsonb,
  videos JSONB NOT NULL DEFAULT '[]'::jsonb,
  engraving JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_essential BOOLEAN NOT NULL DEFAULT FALSE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  source TEXT DEFAULT 'supabase',
  legacy_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.products ADD COLUMN IF NOT EXISTS version BIGINT NOT NULL DEFAULT 1;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS sync_source TEXT DEFAULT 'supabase';
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS sync_op_id TEXT;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_products_category_active ON public.products (category_id, active);
CREATE INDEX IF NOT EXISTS idx_products_updated_at ON public.products (updated_at DESC);

-- 3. Categories
CREATE TABLE IF NOT EXISTS public.categories (
  id TEXT PRIMARY KEY,
  name_fr TEXT NOT NULL,
  name_en TEXT,
  slogan_fr TEXT,
  slogan_en TEXT,
  icon TEXT,
  image_url TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  version BIGINT NOT NULL DEFAULT 1,
  sync_source TEXT DEFAULT 'backend',
  sync_op_id TEXT,
  legacy_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.categories ADD COLUMN IF NOT EXISTS slogan_fr TEXT;
ALTER TABLE public.categories ADD COLUMN IF NOT EXISTS slogan_en TEXT;

CREATE INDEX IF NOT EXISTS idx_categories_sort ON public.categories (sort_order ASC, id ASC);

-- 4. Orders + Order Status Histories
ALTER TABLE IF EXISTS public.orders ADD COLUMN IF NOT EXISTS version BIGINT NOT NULL DEFAULT 1;
ALTER TABLE IF EXISTS public.orders ADD COLUMN IF NOT EXISTS sync_source TEXT DEFAULT 'backend';
ALTER TABLE IF EXISTS public.orders ADD COLUMN IF NOT EXISTS sync_op_id TEXT;
ALTER TABLE IF EXISTS public.orders ADD COLUMN IF NOT EXISTS customer_id TEXT;
ALTER TABLE IF EXISTS public.orders ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS public.order_histories (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  previous_status TEXT,
  new_status TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT 'system',
  note TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_order_histories_order_id ON public.order_histories (order_id, created_at DESC);

-- 5. Customer Profiles & Loyalty
CREATE TABLE IF NOT EXISTS public.customer_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT,
  email TEXT,
  preferred_lang TEXT NOT NULL DEFAULT 'fr',
  favorites JSONB NOT NULL DEFAULT '[]'::jsonb,
  loyalty_points INTEGER NOT NULL DEFAULT 0 CHECK (loyalty_points >= 0),
  referral_code TEXT,
  referred_by TEXT,
  addresses JSONB NOT NULL DEFAULT '[]'::jsonb,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  version BIGINT NOT NULL DEFAULT 1,
  sync_source TEXT DEFAULT 'backend',
  sync_op_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_customer_profiles_phone ON public.customer_profiles (phone);

-- 6. Reviews & Pending Reviews (additive columns onto pre-existing public.reviews)
CREATE TABLE IF NOT EXISTS public.reviews (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL DEFAULT 'general',
  author_name TEXT NOT NULL DEFAULT 'Client',
  rating INTEGER NOT NULL DEFAULT 5 CHECK (rating BETWEEN 1 AND 5),
  comment TEXT,
  text_fr TEXT,
  text_en TEXT,
  image_url TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  approved BOOLEAN NOT NULL DEFAULT FALSE,
  verified BOOLEAN NOT NULL DEFAULT FALSE,
  verified_order_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.reviews ADD COLUMN IF NOT EXISTS text_fr TEXT;
ALTER TABLE public.reviews ADD COLUMN IF NOT EXISTS text_en TEXT;
ALTER TABLE public.reviews ADD COLUMN IF NOT EXISTS approved BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.reviews ADD COLUMN IF NOT EXISTS verified BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.reviews ADD COLUMN IF NOT EXISTS verified_order_id TEXT;
ALTER TABLE public.reviews ADD COLUMN IF NOT EXISTS version BIGINT NOT NULL DEFAULT 1;
ALTER TABLE public.reviews ADD COLUMN IF NOT EXISTS sync_source TEXT DEFAULT 'backend';
ALTER TABLE public.reviews ADD COLUMN IF NOT EXISTS sync_op_id TEXT;
ALTER TABLE public.reviews ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE TABLE IF NOT EXISTS public.pending_reviews (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL DEFAULT 'general',
  author_name TEXT NOT NULL DEFAULT 'Client',
  rating INTEGER NOT NULL DEFAULT 5 CHECK (rating BETWEEN 1 AND 5),
  comment TEXT NOT NULL,
  image_url TEXT,
  moderation_status TEXT NOT NULL DEFAULT 'pending',
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ,
  reviewed_by TEXT
);

-- 7. Lookbook (ensure base table + additive sync columns onto pre-existing public.lookbook)
CREATE TABLE IF NOT EXISTS public.lookbook (
  id TEXT PRIMARY KEY,
  title_fr TEXT,
  title_en TEXT,
  description_fr TEXT,
  description_en TEXT,
  video_url TEXT,
  video_type TEXT DEFAULT 'direct',
  media_url TEXT,
  thumbnail_url TEXT,
  storage_path TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  legacy_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.lookbook ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE public.lookbook ADD COLUMN IF NOT EXISTS version BIGINT NOT NULL DEFAULT 1;
ALTER TABLE public.lookbook ADD COLUMN IF NOT EXISTS sync_source TEXT DEFAULT 'backend';
ALTER TABLE public.lookbook ADD COLUMN IF NOT EXISTS sync_op_id TEXT;
ALTER TABLE public.lookbook ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- 8. Media References Ledger (tracks hash-verified uploads & migrations)
CREATE TABLE IF NOT EXISTS public.media_references (
  id TEXT PRIMARY KEY,
  asset_key TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  field_path TEXT NOT NULL,
  original_url TEXT,
  migrated_url TEXT,
  storage_bucket TEXT,
  storage_path TEXT,
  mime_type TEXT,
  byte_size BIGINT,
  sha256 TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'uploaded', 'verified', 'failed', 'skipped')),
  verified_at TIMESTAMPTZ,
  last_checked_at TIMESTAMPTZ,
  error_message TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT media_references_asset_key_uniq UNIQUE (asset_key)
);

CREATE INDEX IF NOT EXISTS idx_media_references_entity ON public.media_references (entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_media_references_status ON public.media_references (status);

-- 9. Promo Codes, Delivery Rules, Quartiers
CREATE TABLE IF NOT EXISTS public.promo_codes (
  code TEXT PRIMARY KEY,
  discount INTEGER NOT NULL DEFAULT 10 CHECK (discount >= 0),
  discount_type TEXT NOT NULL DEFAULT 'percent',
  used BOOLEAN NOT NULL DEFAULT FALSE,
  used_at TIMESTAMPTZ,
  used_by_order_id TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  version BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.delivery_rules (
  id TEXT PRIMARY KEY,
  city TEXT NOT NULL,
  zone TEXT,
  fee INTEGER NOT NULL DEFAULT 0 CHECK (fee >= 0),
  delay_label TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.quartiers (
  id TEXT PRIMARY KEY,
  city TEXT NOT NULL DEFAULT 'Douala',
  name TEXT NOT NULL,
  zone TEXT,
  fee INTEGER NOT NULL DEFAULT 0 CHECK (fee >= 0),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 10. Contest & Referral Tables
CREATE TABLE IF NOT EXISTS public.contest_state (
  id TEXT PRIMARY KEY DEFAULT 'default',
  active BOOLEAN NOT NULL DEFAULT FALSE,
  title_fr TEXT,
  title_en TEXT,
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  lots JSONB NOT NULL DEFAULT '[]'::jsonb,
  quiz JSONB NOT NULL DEFAULT '[]'::jsonb,
  winners JSONB NOT NULL DEFAULT '[]'::jsonb,
  version BIGINT NOT NULL DEFAULT 1,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.contest_participants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  email TEXT,
  city TEXT,
  answers JSONB NOT NULL DEFAULT '{}'::jsonb,
  score INTEGER NOT NULL DEFAULT 0,
  eligible BOOLEAN NOT NULL DEFAULT TRUE,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_contest_participants_phone ON public.contest_participants (phone);

CREATE TABLE IF NOT EXISTS public.contest_audit_logs (
  id BIGSERIAL PRIMARY KEY,
  action TEXT NOT NULL,
  actor TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.referrals (
  user_id TEXT PRIMARY KEY,
  points INTEGER NOT NULL DEFAULT 0 CHECK (points >= 0),
  referral_code TEXT,
  total_referrals INTEGER NOT NULL DEFAULT 0 CHECK (total_referrals >= 0),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.referral_history (
  id TEXT PRIMARY KEY,
  parrain_id TEXT NOT NULL,
  filleul_id TEXT NOT NULL,
  parrain_name TEXT,
  filleul_name TEXT,
  pts_parrain INTEGER NOT NULL DEFAULT 0,
  pts_filleul INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT referral_history_pair_uniq UNIQUE (parrain_id, filleul_id)
);

CREATE TABLE IF NOT EXISTS public.stock_notifications (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL,
  customer_name TEXT,
  customer_phone TEXT,
  customer_email TEXT,
  notified BOOLEAN NOT NULL DEFAULT FALSE,
  notified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 11. Admin & App Config Records
CREATE TABLE IF NOT EXISTS public.admin_settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.app_config (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_public BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.admin_auth_records (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL DEFAULT 'admin',
  password_hash TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'claimed',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 12. Dual-DB Synchronization Core Tables (Outbox, Metadata, Conflicts, Tombstones, Reconciliation)
CREATE TABLE IF NOT EXISTS public.sync_metadata (
  entity_key TEXT PRIMARY KEY,
  collection_name TEXT NOT NULL,
  record_id TEXT NOT NULL,
  supabase_version BIGINT NOT NULL DEFAULT 0,
  firebase_version BIGINT NOT NULL DEFAULT 0,
  last_source TEXT,
  last_op_id TEXT,
  content_hash TEXT,
  last_synced_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.sync_outbox (
  operation_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL,
  collection_name TEXT NOT NULL,
  record_id TEXT NOT NULL,
  operation_type TEXT NOT NULL CHECK (operation_type IN ('upsert', 'patch', 'delete', 'restore')),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_system TEXT NOT NULL,
  target_system TEXT NOT NULL CHECK (target_system IN ('supabase', 'firebase', 'both')),
  version BIGINT NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'completed', 'dead_letter', 'conflict', 'quarantined')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 8 CHECK (max_attempts >= 1),
  last_error TEXT,
  next_retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
);

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.sync_outbox'::regclass
      AND conname = 'sync_outbox_status_check'
      AND pg_get_constraintdef(oid) NOT LIKE '%quarantined%'
  ) THEN
    ALTER TABLE public.sync_outbox DROP CONSTRAINT sync_outbox_status_check;
    ALTER TABLE public.sync_outbox
      ADD CONSTRAINT sync_outbox_status_check
      CHECK (status IN ('pending', 'processing', 'completed', 'dead_letter', 'conflict', 'quarantined'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_sync_outbox_status_next_retry
  ON public.sync_outbox (status, next_retry_at ASC);
CREATE INDEX IF NOT EXISTS idx_sync_outbox_idempotency
  ON public.sync_outbox (idempotency_key);

CREATE TABLE IF NOT EXISTS public.sync_conflicts (
  id TEXT PRIMARY KEY,
  collection_name TEXT NOT NULL,
  record_id TEXT NOT NULL,
  source_system TEXT NOT NULL,
  target_system TEXT NOT NULL,
  source_version BIGINT NOT NULL DEFAULT 0,
  target_version BIGINT NOT NULL DEFAULT 0,
  source_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  target_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  diff_summary JSONB NOT NULL DEFAULT '[]'::jsonb,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved_keep_source', 'resolved_keep_target', 'resolved_merged', 'dismissed')),
  resolved_payload JSONB,
  resolved_by TEXT,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sync_conflicts_status
  ON public.sync_conflicts (status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.sync_tombstones (
  id TEXT PRIMARY KEY,
  collection_name TEXT NOT NULL,
  record_id TEXT NOT NULL,
  deleted_by TEXT NOT NULL DEFAULT 'admin',
  reason TEXT,
  snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  supabase_acked BOOLEAN NOT NULL DEFAULT FALSE,
  firebase_acked BOOLEAN NOT NULL DEFAULT FALSE,
  deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  restored_at TIMESTAMPTZ,
  restored_by TEXT,
  CONSTRAINT sync_tombstones_collection_record_uniq UNIQUE (collection_name, record_id)
);

CREATE TABLE IF NOT EXISTS public.product_reconciliation_audit (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL,
  classification TEXT NOT NULL,
  occurrence_indices JSONB NOT NULL DEFAULT '[]'::jsonb,
  differences JSONB NOT NULL DEFAULT '[]'::jsonb,
  canonical_snapshot JSONB,
  candidate_snapshots JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending_review',
  resolved_by TEXT,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 13. Row-Level Security (RLS) Hardening
ALTER TABLE public.migration_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.store_data ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_histories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customer_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pending_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.media_references ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.promo_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.delivery_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quartiers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contest_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contest_participants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contest_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.referrals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.referral_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_auth_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lookbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sync_metadata ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sync_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sync_conflicts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sync_tombstones ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.product_reconciliation_audit ENABLE ROW LEVEL SECURITY;

-- Non-PII public catalog read policies (preserve anonymous catalog browsing; all writes via backend service_role)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'products' AND policyname = 'products_public_read') THEN
    CREATE POLICY products_public_read ON public.products FOR SELECT TO anon, authenticated USING (COALESCE(is_deleted, FALSE) = FALSE);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'categories' AND policyname = 'categories_public_read') THEN
    CREATE POLICY categories_public_read ON public.categories FOR SELECT TO anon, authenticated USING (active = TRUE);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'lookbook' AND policyname = 'lookbook_public_read') THEN
    CREATE POLICY lookbook_public_read ON public.lookbook FOR SELECT TO anon, authenticated USING (active = TRUE);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'reviews' AND policyname = 'reviews_public_approved_read') THEN
    CREATE POLICY reviews_public_approved_read ON public.reviews FOR SELECT TO anon, authenticated USING (status = 'approved' OR approved = TRUE);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'delivery_rules' AND policyname = 'delivery_rules_public_read') THEN
    CREATE POLICY delivery_rules_public_read ON public.delivery_rules FOR SELECT TO anon, authenticated USING (active = TRUE);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'quartiers' AND policyname = 'quartiers_public_read') THEN
    CREATE POLICY quartiers_public_read ON public.quartiers FOR SELECT TO anon, authenticated USING (active = TRUE);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'app_config' AND policyname = 'app_config_public_read') THEN
    CREATE POLICY app_config_public_read ON public.app_config FOR SELECT TO anon, authenticated USING (is_public = TRUE);
  END IF;
END $$;

-- Record this migration idempotently
INSERT INTO public.migration_history (id, description)
VALUES ('20261204_unified_dual_sync_schema', 'Unified additive business + dual-DB outbox, conflict, tombstone, media, and reconciliation schema')
ON CONFLICT (id) DO NOTHING;

-- ============================================================================
-- ROLLBACK NOTE (Manual ONLY if reverting new sync infrastructure; never run in production casually):
-- DROP TABLE IF EXISTS public.product_reconciliation_audit, public.sync_tombstones, public.sync_conflicts,
--   public.sync_outbox, public.sync_metadata, public.admin_auth_records, public.app_config,
--   public.admin_settings, public.stock_notifications, public.referral_history, public.referrals,
--   public.contest_audit_logs, public.contest_participants, public.contest_state, public.quartiers,
--   public.delivery_rules, public.promo_codes, public.media_references, public.pending_reviews,
--   public.customer_profiles, public.order_histories, public.categories, public.migration_history;
-- ============================================================================
