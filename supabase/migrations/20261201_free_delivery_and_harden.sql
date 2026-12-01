-- ============================================================================
-- L'EMPREINTE D'EMIL — Non-Destructive Additive Migration
-- Free Delivery Promotional Campaign (Max 10 Confirmed Orders, Deadline 2027-01-02 Africa/Douala)
-- + Authoritative Server Orders & Key-Value Store Hardening
--
-- SAFE TO RE-RUN: Uses IF NOT EXISTS / ON CONFLICT DO NOTHING / CREATE OR REPLACE.
-- DOES NOT DROP, TRUNCATE, OR MODIFY EXISTING products, reviews, lookbook ROWS.
-- ============================================================================

-- 1. Key-value fallback / config store expected by backend/server.js
CREATE TABLE IF NOT EXISTS public.store_data (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Promotional campaigns registry
CREATE TABLE IF NOT EXISTS public.promo_campaigns (
  id TEXT PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  max_slots INTEGER NOT NULL DEFAULT 10 CHECK (max_slots >= 0),
  deadline_at TIMESTAMPTZ NOT NULL DEFAULT '2027-01-02T23:59:59+01:00',
  timezone TEXT NOT NULL DEFAULT 'Africa/Douala',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by TEXT
);

-- Seed campaign idempotently without overwriting admin toggle state if already present
INSERT INTO public.promo_campaigns (id, slug, name, enabled, max_slots, deadline_at, timezone)
VALUES (
  'free-delivery-2027',
  'free-delivery-2027',
  'Livraison offerte — 10 premières commandes',
  TRUE,
  10,
  '2027-01-02T23:59:59+01:00',
  'Africa/Douala'
)
ON CONFLICT (id) DO NOTHING;

-- 3. Promotional slot reservations & confirmations (atomic capacity state machine)
CREATE TABLE IF NOT EXISTS public.promo_reservations (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES public.promo_campaigns(id) ON DELETE RESTRICT,
  order_id TEXT NOT NULL,
  idempotency_key TEXT,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'confirmed', 'released', 'failed', 'cancelled', 'expired')),
  customer_name TEXT,
  customer_phone TEXT,
  city TEXT,
  quartier TEXT,
  address TEXT,
  subtotal INTEGER NOT NULL DEFAULT 0 CHECK (subtotal >= 0),
  normal_delivery_fee INTEGER NOT NULL DEFAULT 0 CHECK (normal_delivery_fee >= 0),
  applied_delivery_fee INTEGER NOT NULL DEFAULT 0 CHECK (applied_delivery_fee >= 0),
  gift_fee INTEGER NOT NULL DEFAULT 0 CHECK (gift_fee >= 0),
  promo_discount INTEGER NOT NULL DEFAULT 0 CHECK (promo_discount >= 0),
  total INTEGER NOT NULL DEFAULT 0 CHECK (total >= 0),
  payment_provider TEXT,
  payment_ref TEXT,
  reserved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  confirmed_at TIMESTAMPTZ,
  released_at TIMESTAMPTZ,
  release_reason TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT promo_reservations_campaign_order_uniq UNIQUE (campaign_id, order_id)
);

CREATE INDEX IF NOT EXISTS idx_promo_reservations_campaign_status
  ON public.promo_reservations (campaign_id, status, expires_at);

CREATE INDEX IF NOT EXISTS idx_promo_reservations_order_id
  ON public.promo_reservations (order_id);

-- 4. Authoritative orders log
CREATE TABLE IF NOT EXISTS public.orders (
  id TEXT PRIMARY KEY,
  reference TEXT,
  customer_name TEXT NOT NULL,
  customer_phone TEXT NOT NULL,
  city TEXT NOT NULL,
  quartier TEXT,
  address TEXT NOT NULL,
  notes TEXT,
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  subtotal INTEGER NOT NULL DEFAULT 0 CHECK (subtotal >= 0),
  normal_delivery_fee INTEGER NOT NULL DEFAULT 0 CHECK (normal_delivery_fee >= 0),
  delivery_fee INTEGER NOT NULL DEFAULT 0 CHECK (delivery_fee >= 0),
  promo_free_delivery BOOLEAN NOT NULL DEFAULT FALSE,
  promo_campaign_id TEXT,
  gift_fee INTEGER NOT NULL DEFAULT 0 CHECK (gift_fee >= 0),
  promo_discount INTEGER NOT NULL DEFAULT 0 CHECK (promo_discount >= 0),
  total INTEGER NOT NULL DEFAULT 0 CHECK (total >= 0),
  method TEXT,
  payment_provider TEXT,
  payment_status TEXT NOT NULL DEFAULT 'pending',
  payment_ref TEXT,
  status TEXT NOT NULL DEFAULT 'En attente',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Additive column guards if public.orders pre-existed with fewer columns
DO $$
BEGIN
  ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS reference TEXT;
  ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS quartier TEXT;
  ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS normal_delivery_fee INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS delivery_fee INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS promo_free_delivery BOOLEAN NOT NULL DEFAULT FALSE;
  ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS promo_campaign_id TEXT;
  ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS gift_fee INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS promo_discount INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS method TEXT;
  ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS payment_provider TEXT;
  ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'pending';
  ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS payment_ref TEXT;
  ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
END $$;

CREATE INDEX IF NOT EXISTS idx_orders_created_at ON public.orders (created_at DESC);

-- 5. Audit logs for admin toggles, slot confirmations, releases, tamper attempts
CREATE TABLE IF NOT EXISTS public.promo_audit_logs (
  id BIGSERIAL PRIMARY KEY,
  campaign_id TEXT NOT NULL,
  action TEXT NOT NULL,
  actor TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_promo_audit_logs_created_at
  ON public.promo_audit_logs (campaign_id, created_at DESC);

-- 6. Row-Level Security (RLS)
ALTER TABLE public.store_data ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.promo_campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.promo_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.promo_audit_logs ENABLE ROW LEVEL SECURITY;

-- Public read allowed ONLY on non-PII promo_campaigns config; all writes/PII strictly via server service_role
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'promo_campaigns' AND policyname = 'promo_campaigns_public_read'
  ) THEN
    CREATE POLICY promo_campaigns_public_read
      ON public.promo_campaigns
      FOR SELECT
      TO anon, authenticated
      USING (TRUE);
  END IF;
END $$;

-- 7. Atomic Concurrency-Safe Slot Reservation Function (PostgreSQL)
CREATE OR REPLACE FUNCTION public.reserve_free_delivery_slot(
  p_campaign_id TEXT,
  p_reservation_id TEXT,
  p_order_id TEXT,
  p_idempotency_key TEXT,
  p_customer_name TEXT,
  p_customer_phone TEXT,
  p_city TEXT,
  p_quartier TEXT,
  p_address TEXT,
  p_subtotal INTEGER,
  p_normal_delivery_fee INTEGER,
  p_gift_fee INTEGER,
  p_promo_discount INTEGER,
  p_ttl_minutes INTEGER DEFAULT 15
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_campaign public.promo_campaigns%ROWTYPE;
  v_existing public.promo_reservations%ROWTYPE;
  v_confirmed INTEGER := 0;
  v_reserved INTEGER := 0;
  v_now TIMESTAMPTZ := NOW();
  v_expires TIMESTAMPTZ := NOW() + make_interval(mins => GREATEST(1, COALESCE(p_ttl_minutes, 15)));
  v_total_standard INTEGER;
  v_total_free INTEGER;
BEGIN
  -- Lock campaign row so parallel transactions serialize cleanly
  SELECT * INTO v_campaign
  FROM public.promo_campaigns
  WHERE id = p_campaign_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('eligible', FALSE, 'reason', 'not_found', 'appliedDeliveryFee', p_normal_delivery_fee);
  END IF;

  -- Expire stale pending reservations first
  UPDATE public.promo_reservations
  SET status = 'expired', released_at = v_now, release_reason = 'ttl_expired'
  WHERE campaign_id = p_campaign_id
    AND status = 'reserved'
    AND expires_at <= v_now;

  -- Idempotency check on existing reservation for this order_id
  SELECT * INTO v_existing
  FROM public.promo_reservations
  WHERE campaign_id = p_campaign_id AND order_id = p_order_id
  FOR UPDATE;

  IF FOUND AND v_existing.status IN ('reserved', 'confirmed') THEN
    RETURN jsonb_build_object(
      'eligible', TRUE,
      'idempotent', TRUE,
      'status', v_existing.status,
      'reservationId', v_existing.id,
      'appliedDeliveryFee', 0,
      'normalDeliveryFee', v_existing.normal_delivery_fee
    );
  END IF;

  IF NOT v_campaign.enabled THEN
    RETURN jsonb_build_object('eligible', FALSE, 'reason', 'disabled', 'appliedDeliveryFee', p_normal_delivery_fee);
  END IF;

  IF v_now > v_campaign.deadline_at THEN
    RETURN jsonb_build_object('eligible', FALSE, 'reason', 'expired', 'appliedDeliveryFee', p_normal_delivery_fee);
  END IF;

  SELECT
    COUNT(*) FILTER (WHERE status = 'confirmed'),
    COUNT(*) FILTER (WHERE status = 'reserved' AND expires_at > v_now)
  INTO v_confirmed, v_reserved
  FROM public.promo_reservations
  WHERE campaign_id = p_campaign_id;

  IF (v_confirmed + v_reserved) >= v_campaign.max_slots THEN
    RETURN jsonb_build_object(
      'eligible', FALSE,
      'reason', 'sold_out',
      'confirmedCount', v_confirmed,
      'reservedCount', v_reserved,
      'remainingSlots', 0,
      'appliedDeliveryFee', p_normal_delivery_fee
    );
  END IF;

  v_total_free := GREATEST(0, COALESCE(p_subtotal, 0) - COALESCE(p_promo_discount, 0) + COALESCE(p_gift_fee, 0));
  v_total_standard := v_total_free + COALESCE(p_normal_delivery_fee, 0);

  INSERT INTO public.promo_reservations (
    id, campaign_id, order_id, idempotency_key, status,
    customer_name, customer_phone, city, quartier, address,
    subtotal, normal_delivery_fee, applied_delivery_fee, gift_fee, promo_discount, total,
    reserved_at, expires_at
  )
  VALUES (
    p_reservation_id, p_campaign_id, p_order_id, p_idempotency_key, 'reserved',
    p_customer_name, p_customer_phone, p_city, p_quartier, p_address,
    GREATEST(0, COALESCE(p_subtotal, 0)), GREATEST(0, COALESCE(p_normal_delivery_fee, 0)), 0,
    GREATEST(0, COALESCE(p_gift_fee, 0)), GREATEST(0, COALESCE(p_promo_discount, 0)), v_total_free,
    v_now, v_expires
  )
  ON CONFLICT (campaign_id, order_id) DO UPDATE
  SET id = EXCLUDED.id,
      idempotency_key = EXCLUDED.idempotency_key,
      status = 'reserved',
      customer_name = EXCLUDED.customer_name,
      customer_phone = EXCLUDED.customer_phone,
      city = EXCLUDED.city,
      quartier = EXCLUDED.quartier,
      address = EXCLUDED.address,
      subtotal = EXCLUDED.subtotal,
      normal_delivery_fee = EXCLUDED.normal_delivery_fee,
      applied_delivery_fee = 0,
      gift_fee = EXCLUDED.gift_fee,
      promo_discount = EXCLUDED.promo_discount,
      total = EXCLUDED.total,
      reserved_at = EXCLUDED.reserved_at,
      expires_at = EXCLUDED.expires_at,
      released_at = NULL,
      release_reason = NULL
  WHERE public.promo_reservations.status <> 'confirmed';

  INSERT INTO public.promo_audit_logs (campaign_id, action, actor, details)
  VALUES (
    p_campaign_id,
    'slot_reserved',
    'checkout-rpc',
    jsonb_build_object(
      'orderId', p_order_id,
      'reservationId', p_reservation_id,
      'city', p_city,
      'quartier', p_quartier,
      'normalDeliveryFee', COALESCE(p_normal_delivery_fee, 0)
    )
  );

  RETURN jsonb_build_object(
    'eligible', TRUE,
    'status', 'reserved',
    'reservationId', p_reservation_id,
    'expiresAt', v_expires,
    'appliedDeliveryFee', 0,
    'normalDeliveryFee', COALESCE(p_normal_delivery_fee, 0),
    'confirmedCount', v_confirmed,
    'reservedCount', v_reserved + 1,
    'remainingSlots', GREATEST(0, v_campaign.max_slots - v_confirmed - (v_reserved + 1)),
    'total', v_total_free,
    'standardTotal', v_total_standard
  );
END;
$$;

-- 8. Atomic Slot Confirmation Function (strictly caps confirmed <= max_slots, idempotent)
CREATE OR REPLACE FUNCTION public.confirm_free_delivery_slot(
  p_campaign_id TEXT,
  p_order_id TEXT,
  p_payment_provider TEXT DEFAULT NULL,
  p_payment_ref TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_campaign public.promo_campaigns%ROWTYPE;
  v_res public.promo_reservations%ROWTYPE;
  v_confirmed INTEGER := 0;
  v_now TIMESTAMPTZ := NOW();
  v_new_id TEXT;
BEGIN
  SELECT * INTO v_campaign
  FROM public.promo_campaigns
  WHERE id = p_campaign_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('confirmed', FALSE, 'reason', 'not_found');
  END IF;

  -- Expire stale locks first so slot #10 is never blocked by abandoned holds
  UPDATE public.promo_reservations
  SET status = 'expired', released_at = v_now, release_reason = 'ttl_expired'
  WHERE campaign_id = p_campaign_id
    AND status = 'reserved'
    AND expires_at <= v_now;

  SELECT * INTO v_res
  FROM public.promo_reservations
  WHERE campaign_id = p_campaign_id AND order_id = p_order_id
  FOR UPDATE;

  IF FOUND AND v_res.status = 'confirmed' THEN
    RETURN jsonb_build_object(
      'confirmed', TRUE,
      'idempotent', TRUE,
      'appliedDeliveryFee', 0,
      'reservationId', v_res.id
    );
  END IF;

  IF NOT v_campaign.enabled OR v_now > v_campaign.deadline_at THEN
    RETURN jsonb_build_object(
      'confirmed', FALSE,
      'reason', CASE WHEN NOT v_campaign.enabled THEN 'disabled' ELSE 'expired' END
    );
  END IF;

  SELECT COUNT(*) INTO v_confirmed
  FROM public.promo_reservations
  WHERE campaign_id = p_campaign_id AND status = 'confirmed';

  IF v_confirmed >= v_campaign.max_slots THEN
    RETURN jsonb_build_object(
      'confirmed', FALSE,
      'reason', 'sold_out',
      'confirmedCount', v_confirmed
    );
  END IF;

  IF FOUND AND v_res.status IN ('reserved', 'expired', 'released', 'cancelled', 'failed') THEN
    UPDATE public.promo_reservations
    SET status = 'confirmed',
        confirmed_at = v_now,
        released_at = NULL,
        release_reason = NULL,
        payment_provider = COALESCE(p_payment_provider, payment_provider),
        payment_ref = COALESCE(p_payment_ref, payment_ref),
        applied_delivery_fee = 0
    WHERE id = v_res.id;

    INSERT INTO public.promo_audit_logs (campaign_id, action, actor, details)
    VALUES (
      p_campaign_id,
      'slot_confirmed',
      'confirm-rpc',
      jsonb_build_object('orderId', p_order_id, 'reservationId', v_res.id, 'confirmedCount', v_confirmed + 1)
    );

    RETURN jsonb_build_object(
      'confirmed', TRUE,
      'appliedDeliveryFee', 0,
      'reservationId', v_res.id,
      'confirmedCount', v_confirmed + 1
    );
  END IF;

  v_new_id := 'res_' || replace(gen_random_uuid()::text, '-', '');
  INSERT INTO public.promo_reservations (
    id, campaign_id, order_id, idempotency_key, status,
    applied_delivery_fee, payment_provider, payment_ref,
    reserved_at, expires_at, confirmed_at
  )
  VALUES (
    v_new_id, p_campaign_id, p_order_id, p_order_id, 'confirmed',
    0, p_payment_provider, p_payment_ref,
    v_now, v_now, v_now
  );

  INSERT INTO public.promo_audit_logs (campaign_id, action, actor, details)
  VALUES (
    p_campaign_id,
    'slot_confirmed_direct',
    'confirm-rpc',
    jsonb_build_object('orderId', p_order_id, 'reservationId', v_new_id, 'confirmedCount', v_confirmed + 1)
  );

  RETURN jsonb_build_object(
    'confirmed', TRUE,
    'appliedDeliveryFee', 0,
    'reservationId', v_new_id,
    'confirmedCount', v_confirmed + 1
  );
END;
$$;

-- Restrict RPC execution strictly to server-side service_role
REVOKE ALL ON FUNCTION public.reserve_free_delivery_slot(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_free_delivery_slot(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.confirm_free_delivery_slot(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_free_delivery_slot(TEXT, TEXT, TEXT, TEXT) TO service_role;

-- ============================================================================
-- ROLLBACK NOTE (Manual only if reverting promotion schema):
-- DROP FUNCTION IF EXISTS public.confirm_free_delivery_slot(TEXT, TEXT, TEXT, TEXT);
-- DROP FUNCTION IF EXISTS public.reserve_free_delivery_slot(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER);
-- DROP TABLE IF EXISTS public.promo_audit_logs;
-- DROP TABLE IF EXISTS public.promo_reservations;
-- DROP TABLE IF EXISTS public.promo_campaigns;
-- DROP TABLE IF EXISTS public.orders;
-- ============================================================================
