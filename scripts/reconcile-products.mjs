#!/usr/bin/env node
/**
 * L'EMPREINTE D'EMIL — Product Catalog Reconciliation CLI
 * Default: --dry-run (reads Firebase RTDB & Supabase REST read-only, outputs report)
 * Use --apply (requires SUPABASE_SERVICE_ROLE_KEY + Firebase Admin credentials) to upsert
 * reconciled canonical products and persist conflict/audit rows into sync_conflicts & product_reconciliation_audit.
 * NEVER auto-deletes conflicting records (such as p1788000534890).
 */

import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { reconcileProductsAcrossDbs } from '../backend/reconciliation-service.js';

const FIREBASE_DB_URL = (process.env.FIREBASE_DB_URL || 'https://lempreinte-d-emil-default-rtdb.europe-west1.firebasedatabase.app').replace(/\/+$/, '');
const EXPLICIT_SUPABASE_URL = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_URL = EXPLICIT_SUPABASE_URL || 'https://qlddwmimgmrqnsfqrftd.supabase.co';
const SUPABASE_ANON_KEY = String(process.env.SUPABASE_ANON_KEY || '').trim() ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFsZGR3bWltZ21ycW5zZnFyZnRkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODk1NjExNDEsImV4cCI6MjEwNTEzNzE0MX0.wpE5jA-ssMkenHoQDp_eFB3tKFiV8WIv3jqn_USQfZo';
const SUPABASE_SERVICE_ROLE_KEY = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

const args = process.argv.slice(2);
const applyMode = args.includes('--apply');
const reportOutIdx = args.indexOf('--out');
const reportOutPath = reportOutIdx >= 0 && args[reportOutIdx + 1] ? path.resolve(args[reportOutIdx + 1]) : null;

function buildSupabaseProductRowSafe(prod) {
  const imgs = Array.isArray(prod.imgs) ? prod.imgs : (Array.isArray(prod.images) ? prod.images : []);
  const titleFr = String(prod.nameFR || prod.title_fr || prod.title || 'Sans titre').trim();
  const titleEn = String(prod.nameEN || prod.title_en || '').trim();
  return {
    id: String(prod.id),
    title: titleFr,
    title_fr: titleFr,
    title_en: titleEn || null,
    description: String(prod.descFR || prod.description_fr || prod.description || '').trim() || null,
    description_fr: String(prod.descFR || prod.description_fr || '').trim() || null,
    description_en: String(prod.descEN || prod.description_en || '').trim() || null,
    name_fr: titleFr,
    name_en: titleEn || null,
    price: Math.max(0, Math.round(Number(prod.price || 0))),
    stock: Math.max(0, Math.round(Number(prod.stock || 0))),
    category_id: String(prod.catId || prod.category_id || 'uncategorized'),
    images: imgs,
    videos: Array.isArray(prod.videos) ? prod.videos : [],
    volumes: Array.isArray(prod.volumes) ? prod.volumes : [],
    variants: Array.isArray(prod.variants) ? prod.variants : [],
    options: Array.isArray(prod.options) ? prod.options : [],
    sizes: Array.isArray(prod.sizes) ? prod.sizes : [],
    colors: Array.isArray(prod.colors) ? prod.colors : [],
    bundle_items: Array.isArray(prod.bundleItems) ? prod.bundleItems : [],
    engraving: prod.engraving && typeof prod.engraving === 'object' ? prod.engraving : {},
    is_essential: Boolean(prod.isEssential),
    active: prod.active !== false,
    source: prod.source || 'firebase-reconciled',
    legacy_data: prod,
    updated_at: new Date().toISOString()
  };
}

async function main() {
  const fbRes = await fetch(`${FIREBASE_DB_URL}/storedData/products.json`);
  if (!fbRes.ok) throw new Error(`Firebase read failed HTTP ${fbRes.status}`);
  const firebaseProducts = await fbRes.json();

  const key = SUPABASE_SERVICE_ROLE_KEY || SUPABASE_ANON_KEY;
  const sbRes = await fetch(`${SUPABASE_URL}/rest/v1/products?select=*`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` }
  });
  const supabaseProducts = sbRes.ok ? await sbRes.json() : [];

  const report = reconcileProductsAcrossDbs({ firebaseProducts, supabaseProducts });

  if (reportOutPath) {
    fs.mkdirSync(path.dirname(reportOutPath), { recursive: true });
    fs.writeFileSync(reportOutPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }

  let appliedStats = null;
  if (applyMode) {
    if (!EXPLICIT_SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      throw new Error('--apply requiert EXPLICITEMENT SUPABASE_URL et SUPABASE_SERVICE_ROLE_KEY (aucune écriture sur projet par défaut).');
    }
    const supa = createClient(EXPLICIT_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false }
    });

    const nowIso = new Date().toISOString();
    let auditSaved = 0;
    let conflictsSaved = 0;
    let upsertedToSupabase = 0;

    for (const dup of report.firebaseDuplicates) {
      const { error: auditErr } = await supa.from('product_reconciliation_audit').upsert({
        id: `rec_${dup.productId}`,
        product_id: dup.productId,
        classification: dup.classification,
        occurrence_indices: dup.indices,
        differences: dup.differences,
        canonical_snapshot: report.canonicalProducts.find((p) => String(p.id) === String(dup.productId)) || null,
        candidate_snapshots: dup.candidates || [],
        status: dup.classification === 'material_conflict' ? 'pending_review' : 'auto_classified',
        created_at: nowIso
      }, { onConflict: 'id' });
      if (!auditErr) auditSaved += 1;

      if (dup.classification === 'material_conflict' && Array.isArray(dup.candidates) && dup.candidates.length >= 2) {
        const { error: cErr } = await supa.from('sync_conflicts').upsert({
          id: `cnf_reconcile_${dup.productId}`,
          collection_name: 'products',
          record_id: dup.productId,
          source_system: `firebase_idx_${dup.candidates[0].indexKey}`,
          target_system: `firebase_idx_${dup.candidates[1].indexKey}`,
          source_version: 1,
          target_version: 1,
          source_payload: dup.candidates[0].product,
          target_payload: dup.candidates[1].product,
          diff_summary: dup.differences,
          reason: 'DUPLICATE_PRODUCT_MATERIAL_CONFLICT',
          status: 'open',
          created_at: nowIso,
          updated_at: nowIso
        }, { onConflict: 'id' });
        if (!cErr) conflictsSaved += 1;
      }
    }

    // Safely mirror Firebase-only products into Supabase WITHOUT deleting or overwriting material conflicts
    const conflictIds = new Set(report.firebaseMaterialConflicts.map((c) => String(c.productId)));
    for (const prod of report.crossDb.onlyInFirebase) {
      if (conflictIds.has(String(prod.id))) {
        // Still insert a non-destructive snapshot if absent, never deleting candidate history
        const { error } = await supa.from('products').upsert(buildSupabaseProductRowSafe(prod), { onConflict: 'id', ignoreDuplicates: true });
        if (!error) upsertedToSupabase += 1;
        continue;
      }
      const { error } = await supa.from('products').upsert(buildSupabaseProductRowSafe(prod), { onConflict: 'id' });
      if (!error) upsertedToSupabase += 1;
    }

    appliedStats = { auditSaved, conflictsSaved, upsertedToSupabase };
  }

  const concise = {
    mode: applyMode ? 'apply' : 'dry-run',
    supabaseHost: new URL(SUPABASE_URL).hostname,
    supabaseUrlExplicit: Boolean(EXPLICIT_SUPABASE_URL),
    firebaseSummary: report.firebaseSummary,
    duplicateBreakdown: report.firebaseDuplicates.map((d) => ({
      productId: d.productId,
      classification: d.classification,
      indices: d.indices,
      action: d.action,
      diffFields: Array.isArray(d.differences)
        ? d.differences.flatMap((x) => (x.diffs ? x.diffs.map((f) => f.field) : []))
        : []
    })),
    crossDbSummary: {
      supabaseRowCount: report.crossDb.supabaseRowCount,
      inSyncCount: report.crossDb.inSyncCount,
      onlyInFirebaseCount: report.crossDb.onlyInFirebaseCount,
      onlyInSupabaseCount: report.crossDb.onlyInSupabaseCount,
      totalUniqueUnion: report.firebaseSummary.uniqueProductIds + report.crossDb.onlyInSupabaseCount,
      divergenceCount: report.crossDb.divergenceCount,
      divergentIds: report.crossDb.divergences.map((d) => ({
        productId: d.productId,
        fields: d.diffs.map((x) => x.field)
      }))
    },
    appliedStats
  };

  console.log(JSON.stringify(concise, null, 2));
}

main().catch((err) => {
  console.error('Reconciliation failed:', err);
  process.exit(1);
});
