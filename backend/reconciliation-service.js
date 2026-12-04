import { computeContentHash, stableCanonicalJson } from './sync-service.js';

/**
 * L'EMPREINTE D'EMIL — Product Catalog & Cross-DB Reconciliation Service
 *
 * Inspects legacy sparse arrays (e.g. Firebase storedData/products with null slots
 * and duplicate IDs), separates safe duplicates from material conflicts, and
 * detects cross-DB divergences between Firebase RTDB and Supabase PostgreSQL
 * without ever silently deleting conflicting records.
 */

const TRIVIAL_KEYS = new Set([
  'updatedAt',
  'updated_at',
  'createdAt',
  'created_at',
  'source',
  '_syncOpId',
  '_syncSource',
  '_syncVersion'
]);

function normalizeEngraving(val) {
  if (!val || typeof val !== 'object') return { enabled: false };
  if (val.enabled === false) return { enabled: false };
  return val;
}

function canonicalBusinessView(product) {
  if (!product || typeof product !== 'object') return null;
  const copy = {};
  for (const key of Object.keys(product).sort()) {
    if (TRIVIAL_KEYS.has(key)) continue;
    if (key === 'engraving') {
      copy.engraving = normalizeEngraving(product.engraving);
    } else {
      copy[key] = product[key];
    }
  }
  return copy;
}

export function diffProductFields(a, b, { ignoreEngravingDisabled = false } = {}) {
  const objA = a && typeof a === 'object' ? a : {};
  const objB = b && typeof b === 'object' ? b : {};
  const keys = new Set([...Object.keys(objA), ...Object.keys(objB)]);
  const diffs = [];

  for (const key of [...keys].sort()) {
    if (TRIVIAL_KEYS.has(key)) continue;
    const valA = ignoreEngravingDisabled && key === 'engraving' ? normalizeEngraving(objA[key]) : objA[key];
    const valB = ignoreEngravingDisabled && key === 'engraving' ? normalizeEngraving(objB[key]) : objB[key];
    if (stableCanonicalJson(valA) !== stableCanonicalJson(valB)) {
      diffs.push({
        field: key,
        first: objA[key] ?? null,
        second: objB[key] ?? null
      });
    }
  }
  return diffs;
}

export function reconcileFirebaseProducts(rawProducts) {
  const entries = [];
  let rawArrayLength = 0;
  let nullSlotCount = 0;

  if (Array.isArray(rawProducts)) {
    rawArrayLength = rawProducts.length;
    rawProducts.forEach((item, index) => {
      if (!item || typeof item !== 'object') {
        nullSlotCount += 1;
      } else {
        entries.push({ indexKey: String(index), numericIndex: index, product: item });
      }
    });
  } else if (rawProducts && typeof rawProducts === 'object') {
    const keys = Object.keys(rawProducts);
    rawArrayLength = keys.length;
    keys.forEach((key) => {
      const item = rawProducts[key];
      if (!item || typeof item !== 'object') {
        nullSlotCount += 1;
      } else {
        entries.push({ indexKey: String(key), numericIndex: Number.isFinite(Number(key)) ? Number(key) : null, product: item });
      }
    });
  }

  const byId = new Map();
  for (const entry of entries) {
    const id = String(entry.product.id || `slot_${entry.indexKey}`).trim();
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push(entry);
  }

  const canonicalProducts = [];
  const duplicates = [];
  const materialConflicts = [];

  for (const [productId, group] of byId.entries()) {
    if (group.length === 1) {
      canonicalProducts.push(group[0].product);
      continue;
    }

    const base = group[0].product;
    let exactMatch = true;
    let businessMatch = true;
    const allRawDiffs = [];
    const allBusinessDiffs = [];

    for (let i = 1; i < group.length; i += 1) {
      const rawDiffs = diffProductFields(base, group[i].product, { ignoreEngravingDisabled: false });
      const bizDiffs = diffProductFields(base, group[i].product, { ignoreEngravingDisabled: true });
      if (rawDiffs.length > 0) {
        exactMatch = false;
        allRawDiffs.push({
          indices: [group[0].indexKey, group[i].indexKey],
          diffs: rawDiffs
        });
      }
      if (bizDiffs.length > 0) {
        businessMatch = false;
        allBusinessDiffs.push({
          indices: [group[0].indexKey, group[i].indexKey],
          diffs: bizDiffs
        });
      }
    }

    if (exactMatch) {
      canonicalProducts.push(base);
      duplicates.push({
        productId,
        classification: 'exact_duplicate',
        indices: group.map((g) => g.indexKey),
        differences: [],
        action: 'safe_deduplicate_preserve_audit',
        canonicalHash: computeContentHash(canonicalBusinessView(base))
      });
    } else if (businessMatch) {
      // Pick the richer non-null metadata variant without dropping anything
      const preferred = group.find((g) => g.product.engraving && typeof g.product.engraving === 'object')?.product || base;
      canonicalProducts.push(preferred);
      duplicates.push({
        productId,
        classification: 'metadata_only_difference',
        indices: group.map((g) => g.indexKey),
        differences: allRawDiffs,
        action: 'safe_merge_preserve_audit',
        canonicalHash: computeContentHash(canonicalBusinessView(preferred))
      });
    } else {
      // Genuine business conflict (e.g. differing categories/prices/titles): DO NOT silently delete either!
      const conflictRecord = {
        productId,
        classification: 'material_conflict',
        indices: group.map((g) => g.indexKey),
        differences: allBusinessDiffs,
        action: 'preserve_both_require_admin_resolution',
        candidates: group.map((g) => ({
          indexKey: g.indexKey,
          product: g.product
        }))
      };
      duplicates.push(conflictRecord);
      materialConflicts.push(conflictRecord);
      // Keep first occurrence in canonical list only tagged with conflict warning; preserve both in candidates/audit
      canonicalProducts.push(base);
    }
  }

  return {
    summary: {
      rawArrayLength,
      nullSlotCount,
      nonNullCount: entries.length,
      uniqueProductIds: byId.size,
      duplicateGroupCount: duplicates.length,
      exactDuplicateCount: duplicates.filter((d) => d.classification === 'exact_duplicate').length,
      metadataOnlyDuplicateCount: duplicates.filter((d) => d.classification === 'metadata_only_difference').length,
      materialConflictCount: materialConflicts.length
    },
    canonicalProducts,
    duplicates,
    materialConflicts
  };
}

export function canonicalizeProductForDiff(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const legacy = raw.legacy_data && typeof raw.legacy_data === 'object' ? raw.legacy_data : {};
  const listVal = (v) => (Array.isArray(v) ? v : (v && typeof v === 'object' ? Object.values(v) : []));
  return {
    id: String(raw.id || legacy.id || '').trim(),
    nameFR: String(raw.nameFR || raw.title_fr || raw.name_fr || raw.title || raw.name || legacy.nameFR || '').trim(),
    nameEN: String(raw.nameEN || raw.title_en || raw.name_en || legacy.nameEN || '').trim(),
    price: Math.max(0, Math.round(Number(raw.price ?? legacy.price ?? 0))),
    stock: Math.max(0, Math.round(Number(raw.stock ?? legacy.stock ?? 0))),
    catId: String(raw.catId || raw.category_id || legacy.catId || '').trim(),
    imgs: listVal(raw.imgs || raw.images || legacy.imgs || legacy.images),
    videos: listVal(raw.videos || raw.videoUrls || legacy.videos),
    active: raw.active !== false && legacy.active !== false,
    isEssential: Boolean(raw.isEssential ?? raw.is_essential ?? legacy.isEssential),
    engraving: normalizeEngraving(raw.engraving ?? legacy.engraving)
  };
}

export function reconcileProductsAcrossDbs({ firebaseProducts, supabaseProducts }) {
  const fbReport = reconcileFirebaseProducts(firebaseProducts);
  const sbList = Array.isArray(supabaseProducts) ? supabaseProducts.filter(Boolean) : [];
  const fbById = new Map(fbReport.canonicalProducts.map((p) => [String(p.id), p]));
  const sbById = new Map(sbList.map((p) => [String(p.id), p]));

  const onlyInFirebase = [];
  const onlyInSupabase = [];
  const crossDbDivergences = [];
  const inSync = [];

  for (const [id, fbProd] of fbById.entries()) {
    const sbRow = sbById.get(id);
    if (!sbRow) {
      onlyInFirebase.push(fbProd);
      continue;
    }
    const fbCanon = canonicalizeProductForDiff(fbProd);
    const sbCanon = canonicalizeProductForDiff(sbRow);
    const diffs = diffProductFields(fbCanon, sbCanon, { ignoreEngravingDisabled: true });

    if (diffs.length > 0) {
      crossDbDivergences.push({
        productId: id,
        diffs,
        firebase: fbProd,
        supabase: sbRow
      });
    } else {
      inSync.push(id);
    }
  }

  for (const [id, sbRow] of sbById.entries()) {
    if (!fbById.has(id)) {
      onlyInSupabase.push(sbRow);
    }
  }

  return {
    firebaseSummary: fbReport.summary,
    firebaseDuplicates: fbReport.duplicates,
    firebaseMaterialConflicts: fbReport.materialConflicts,
    canonicalProducts: fbReport.canonicalProducts,
    crossDb: {
      supabaseRowCount: sbList.length,
      inSyncCount: inSync.length,
      onlyInFirebaseCount: onlyInFirebase.length,
      onlyInSupabaseCount: onlyInSupabase.length,
      divergenceCount: crossDbDivergences.length,
      onlyInFirebase,
      onlyInSupabase,
      divergences: crossDbDivergences
    }
  };
}
