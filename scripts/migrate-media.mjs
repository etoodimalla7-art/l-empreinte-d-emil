#!/usr/bin/env node
/**
 * L'EMPREINTE D'EMIL — Hash-Verified Media Migration CLI
 * Default: --dry-run (audits all Base64 & external media assets without modifying anything).
 * Use --apply (requires SUPABASE_SERVICE_ROLE_KEY) to upload to Supabase Storage and verify
 * exact destination SHA-256 + HTTP 200 before recording verified entries in media_references.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import {
  extractMediaInventoryFromStore,
  decodeAndValidateBase64Asset,
  migrateSingleAsset
} from '../backend/media-migration.js';

import { validateMigrationTargetEnv } from './supabase-env-guard.mjs';

const FIREBASE_DB_URL = (process.env.FIREBASE_DB_URL || 'https://lempreinte-d-emil-default-rtdb.europe-west1.firebasedatabase.app').replace(/\/+$/, '');

const args = process.argv.slice(2);
const applyMode = args.includes('--apply');
const checkRemote = args.includes('--check-remote');
const outIdx = args.indexOf('--out');
const outPath = outIdx >= 0 && args[outIdx + 1] ? path.resolve(args[outIdx + 1]) : null;

async function main() {
  const { supabaseUrl, hostname, serviceRoleKey, activeKey } = validateMigrationTargetEnv({
    env: process.env,
    applyMode
  });

  // Lecture seule stricte de Firebase RTDB (GET uniquement)
  const fbRes = await fetch(`${FIREBASE_DB_URL}/storedData.json`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    cache: 'no-store'
  });
  if (!fbRes.ok) throw new Error(`Firebase storedData read failed HTTP ${fbRes.status}`);
  const storedData = await fbRes.json();

  const [prodRes, lookRes] = await Promise.all([
    fetch(`${supabaseUrl}/rest/v1/products?select=id,images,videos,legacy_data`, {
      method: 'GET',
      headers: { apikey: activeKey, Authorization: `Bearer ${activeKey}`, Accept: 'application/json' },
      cache: 'no-store'
    }),
    fetch(`${supabaseUrl}/rest/v1/lookbook?select=*`, {
      method: 'GET',
      headers: { apikey: activeKey, Authorization: `Bearer ${activeKey}`, Accept: 'application/json' },
      cache: 'no-store'
    })
  ]);
  const supabaseProducts = prodRes.ok ? await prodRes.json() : [];
  const supabaseLookbook = lookRes.ok ? await lookRes.json() : [];

  const inventory = extractMediaInventoryFromStore({
    storedData,
    supabaseProducts,
    supabaseLookbook,
    activeSupabaseUrl: supabaseUrl
  });

  const supaClient = applyMode
    ? createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } })
    : null;

  const results = [];
  let base64Valid = 0;
  let base64Invalid = 0;
  let base64TotalBytes = 0;
  let verifiedMigrations = 0;
  let failedMigrations = 0;

  for (const asset of inventory) {
    if (asset.kind === 'base64') {
      const dec = decodeAndValidateBase64Asset(asset.originalUrl);
      if (dec.valid) {
        base64Valid += 1;
        base64TotalBytes += dec.byteSize;
      } else {
        base64Invalid += 1;
      }
      if (applyMode) {
        const res = await migrateSingleAsset({ asset, supaClient, dryRun: false });
        results.push(res);
        if (res.verified) verifiedMigrations += 1;
        else failedMigrations += 1;

        await supaClient.from('media_references').upsert({
          id: asset.assetKey,
          asset_key: asset.assetKey,
          entity_type: asset.entityType,
          entity_id: asset.entityId,
          field_path: asset.fieldPath,
          original_url: asset.originalUrl.slice(0, 128),
          migrated_url: res.verified ? res.migratedUrl : null,
          storage_bucket: res.storageBucket || null,
          storage_path: res.storagePath || null,
          mime_type: res.mimeType || dec.mime || null,
          byte_size: res.byteSize || dec.byteSize || null,
          sha256: res.sha256 || dec.sha256 || null,
          status: res.verified ? 'verified' : 'failed',
          verified_at: res.verified ? res.verifiedAt : null,
          last_checked_at: new Date().toISOString(),
          error_message: res.reason || null,
          updated_at: new Date().toISOString()
        }, { onConflict: 'asset_key' });
      } else {
        results.push({
          assetKey: asset.assetKey,
          entityType: asset.entityType,
          entityId: asset.entityId,
          fieldPath: asset.fieldPath,
          source: asset.source,
          kind: asset.kind,
          valid: dec.valid,
          mime: dec.mime || null,
          byteSize: dec.byteSize || 0,
          sha256: dec.sha256 || null,
          reason: dec.reason || null
        });
      }
    } else if (applyMode || checkRemote) {
      const res = await migrateSingleAsset({ asset, supaClient, dryRun: !applyMode });
      results.push(res);
      if (applyMode) {
        if (res.verified) verifiedMigrations += 1;
        else failedMigrations += 1;
        await supaClient.from('media_references').upsert({
          id: asset.assetKey,
          asset_key: asset.assetKey,
          entity_type: asset.entityType,
          entity_id: asset.entityId,
          field_path: asset.fieldPath,
          original_url: asset.originalUrl,
          migrated_url: res.verified ? res.migratedUrl : null,
          storage_bucket: res.storageBucket || null,
          storage_path: res.storagePath || null,
          mime_type: res.mimeType || null,
          byte_size: res.byteSize || null,
          sha256: res.sha256 || null,
          status: res.verified ? 'verified' : 'failed',
          verified_at: res.verified ? (res.verifiedAt || new Date().toISOString()) : null,
          last_checked_at: new Date().toISOString(),
          error_message: res.reason || null,
          updated_at: new Date().toISOString()
        }, { onConflict: 'asset_key' });
      }
    } else {
      results.push({
        assetKey: asset.assetKey,
        entityType: asset.entityType,
        entityId: asset.entityId,
        fieldPath: asset.fieldPath,
        source: asset.source,
        kind: asset.kind,
        supabaseProjectHost: asset.supabaseProjectHost,
        matchesConfiguredSupabase: asset.matchesConfiguredSupabase,
        originalUrl: asset.originalUrl
      });
    }
  }

  const summary = {
    mode: applyMode ? 'apply' : 'dry-run',
    supabaseHost: hostname,
    supabaseUrlExplicit: true,
    totalReferences: inventory.length,
    byKind: {
      base64: inventory.filter((a) => a.kind === 'base64').length,
      supabase_storage: inventory.filter((a) => a.kind === 'supabase_storage').length,
      external_url: inventory.filter((a) => a.kind === 'external_url').length
    },
    base64Validation: {
      valid: base64Valid,
      invalid: base64Invalid,
      totalBytes: base64TotalBytes
    },
    ...(applyMode ? { verifiedMigrations, failedMigrations } : {}),
    externalHosts: [...new Set(
      inventory
        .filter((a) => a.kind === 'external_url')
        .map((a) => {
          try { return new URL(a.originalUrl).hostname; } catch { return 'invalid-url'; }
        })
    )]
  };

  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify({ summary, results }, null, 2) + '\n', 'utf8');
  }

  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error('Media audit/migration failed:', err);
  process.exit(1);
});
