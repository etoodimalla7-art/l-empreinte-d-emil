#!/usr/bin/env node
/**
 * L'EMPREINTE D'EMIL — Read-Only Production Backup & Integrity Verification Script
 * Exports full Firebase RTDB tree, individual collections, and Supabase public REST snapshot
 * into a timestamped backup directory outside the public web root, with SHA-256 checksums.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const FIREBASE_DB_URL = (process.env.FIREBASE_DB_URL || 'https://lempreinte-d-emil-default-rtdb.europe-west1.firebasedatabase.app').replace(/\/+$/, '');
const SUPABASE_URL = (process.env.SUPABASE_URL || 'https://qlddwmimgmrqnsfqrftd.supabase.co').replace(/\/+$/, '');
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFsZGR3bWltZ21ycW5zZnFyZnRkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODk1NjExNDEsImV4cCI6MjEwNTEzNzE0MX0.wpE5jA-ssMkenHoQDp_eFB3tKFiV8WIv3jqn_USQfZo';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out-dir' && argv[i + 1]) {
      args.outDir = argv[++i];
    } else if (a === '--no-tar') {
      args.noTar = true;
    }
  }
  return args;
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function writeJsonFile(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const text = JSON.stringify(data, null, 2) + '\n';
  fs.writeFileSync(filePath, text, 'utf8');
  return {
    bytes: Buffer.byteLength(text, 'utf8'),
    sha256: sha256Buffer(Buffer.from(text, 'utf8'))
  };
}

async function fetchJson(url, headers = {}) {
  const res = await fetch(url, { headers });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} for ${url}: ${text.slice(0, 200)}`);
  }
  return { data: JSON.parse(text), rawText: text, status: res.status };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const backupRoot = path.resolve(args.outDir || `/app/backups/emil-rtdb-backup-${stamp}`);
  fs.mkdirSync(backupRoot, { recursive: true });

  console.log(`Starting read-only production backup -> ${backupRoot}`);

  // 1. Export full Firebase RTDB JSON
  const fullResp = await fetchJson(`${FIREBASE_DB_URL}/.json`);
  const fullData = fullResp.data || {};
  const checksumEntries = [];

  const fullPath = path.join(backupRoot, 'firebase-rtdb-full.json');
  fs.writeFileSync(fullPath, fullResp.rawText, 'utf8');
  const fullRawHash = sha256Buffer(Buffer.from(fullResp.rawText, 'utf8'));
  checksumEntries.push({ file: 'firebase-rtdb-full.json', sha256: fullRawHash, bytes: Buffer.byteLength(fullResp.rawText, 'utf8') });

  // 2. Export individual Firebase root nodes & storedData keys
  const collectionManifest = {
    createdAt: new Date().toISOString(),
    firebaseDbUrl: FIREBASE_DB_URL,
    supabaseUrl: SUPABASE_URL,
    firebaseRootNodes: {},
    storedDataKeys: {},
    supabaseTables: {}
  };

  for (const [rootKey, rootVal] of Object.entries(fullData)) {
    if (rootKey === 'storedData' && rootVal && typeof rootVal === 'object') {
      for (const [sdKey, sdVal] of Object.entries(rootVal)) {
        const rel = path.join('firebase', 'storedData', `${sdKey}.json`);
        const info = writeJsonFile(path.join(backupRoot, rel), sdVal);
        checksumEntries.push({ file: rel, sha256: info.sha256, bytes: info.bytes });
        const count = Array.isArray(sdVal)
          ? sdVal.filter((x) => x !== null && x !== undefined).length
          : (sdVal && typeof sdVal === 'object' ? Object.keys(sdVal).length : 1);
        collectionManifest.storedDataKeys[sdKey] = {
          file: rel,
          bytes: info.bytes,
          sha256: info.sha256,
          rawLength: Array.isArray(sdVal) ? sdVal.length : null,
          nonNullCount: count
        };
      }
    } else {
      const rel = path.join('firebase', 'root', `${rootKey}.json`);
      const info = writeJsonFile(path.join(backupRoot, rel), rootVal);
      checksumEntries.push({ file: rel, sha256: info.sha256, bytes: info.bytes });
      collectionManifest.firebaseRootNodes[rootKey] = {
        file: rel,
        bytes: info.bytes,
        sha256: info.sha256,
        count: rootVal && typeof rootVal === 'object' ? Object.keys(rootVal).length : 1
      };
    }
  }

  // 3. Product ID manifest & duplicate inspection
  const rawProducts = Array.isArray(fullData.storedData?.products) ? fullData.storedData.products : [];
  const seenIds = new Map();
  const productManifest = {
    rawArrayLength: rawProducts.length,
    nullSlotCount: 0,
    nonNullProductCount: 0,
    uniqueProductIds: 0,
    duplicateIds: [],
    entries: []
  };

  rawProducts.forEach((item, index) => {
    if (!item || typeof item !== 'object') {
      productManifest.nullSlotCount += 1;
      return;
    }
    productManifest.nonNullProductCount += 1;
    const id = String(item.id || `slot_${index}`);
    if (!seenIds.has(id)) {
      seenIds.set(id, []);
    }
    seenIds.get(id).push(index);
    productManifest.entries.push({
      index,
      id,
      name: item.name || item.nameFR || '',
      catId: item.catId || item.category || null,
      price: item.price ?? null,
      stock: item.stock ?? null
    });
  });

  productManifest.uniqueProductIds = seenIds.size;
  for (const [id, indices] of seenIds.entries()) {
    if (indices.length > 1) {
      productManifest.duplicateIds.push({ id, indices });
    }
  }

  const prodManifestInfo = writeJsonFile(path.join(backupRoot, 'product-id-manifest.json'), productManifest);
  checksumEntries.push({ file: 'product-id-manifest.json', ...prodManifestInfo });

  // 4. Read-only Supabase snapshot for accessible tables
  const candidateTables = [
    'products', 'lookbook', 'reviews', 'store_data', 'categories',
    'orders', 'promo_campaigns', 'promo_reservations', 'promo_audit_logs',
    'sync_outbox', 'sync_conflicts', 'sync_tombstones'
  ];

  for (const tbl of candidateTables) {
    try {
      const url = `${SUPABASE_URL}/rest/v1/${tbl}?select=*`;
      const res = await fetch(url, {
        headers: {
          apikey: SUPABASE_KEY,
          Authorization: `Bearer ${SUPABASE_KEY}`
        }
      });
      if (!res.ok) {
        collectionManifest.supabaseTables[tbl] = { accessible: false, status: res.status };
        continue;
      }
      const rows = await res.json();
      const rel = path.join('supabase', `${tbl}.json`);
      const info = writeJsonFile(path.join(backupRoot, rel), rows);
      checksumEntries.push({ file: rel, sha256: info.sha256, bytes: info.bytes });
      collectionManifest.supabaseTables[tbl] = {
        accessible: true,
        status: res.status,
        rowCount: Array.isArray(rows) ? rows.length : 0,
        file: rel,
        bytes: info.bytes,
        sha256: info.sha256
      };
    } catch (err) {
      collectionManifest.supabaseTables[tbl] = { accessible: false, error: err.message };
    }
  }

  const manifestInfo = writeJsonFile(path.join(backupRoot, 'manifest.json'), collectionManifest);
  checksumEntries.push({ file: 'manifest.json', ...manifestInfo });

  const restoreGuide = `# Restore Guide — L'EMPREINTE D'EMIL\n\nGenerated: ${collectionManifest.createdAt}\nBackup Directory: ${backupRoot}\n\n## Verify Checksums\n\`\`\`bash\ncd ${backupRoot}\nsha256sum -c SHA256SUMS.txt\n\`\`\`\n\n## Restore Firebase RTDB (only if catastrophic recovery is required)\n- Target: ${FIREBASE_DB_URL}\n- File: firebase-rtdb-full.json (SHA-256: ${fullRawHash})\n- Use Firebase Console -> Realtime Database -> Import JSON, or authenticated Admin SDK \`db.ref('/').set(data)\` against a staging instance first.\n\n## Restore Supabase\n- Apply schema migrations in \`supabase/migrations/\` first.\n- Rehydrate \`products\`, \`lookbook\`, \`reviews\`, and \`store_data\` from \`supabase/*.json\` and \`firebase/storedData/*.json\` via \`scripts/reconcile-products.mjs --apply\` and backend sync tools.\n`;
  fs.writeFileSync(path.join(backupRoot, 'RESTORE.md'), restoreGuide, 'utf8');
  checksumEntries.push({
    file: 'RESTORE.md',
    sha256: sha256Buffer(Buffer.from(restoreGuide, 'utf8')),
    bytes: Buffer.byteLength(restoreGuide, 'utf8')
  });

  // Sort deterministically & write SHA256SUMS.txt
  checksumEntries.sort((a, b) => a.file.localeCompare(b.file));
  const sumsText = checksumEntries.map((e) => `${e.sha256}  ${e.file}`).join('\n') + '\n';
  fs.writeFileSync(path.join(backupRoot, 'SHA256SUMS.txt'), sumsText, 'utf8');

  // Verify checksums immediately
  const verifyOut = execFileSync('sha256sum', ['-c', 'SHA256SUMS.txt'], { cwd: backupRoot, encoding: 'utf8' });

  let tarPath = null;
  if (!args.noTar) {
    tarPath = `${backupRoot}.tar.gz`;
    execFileSync('tar', ['-czf', tarPath, '-C', path.dirname(backupRoot), path.basename(backupRoot)]);
  }

  console.log(JSON.stringify({
    ok: true,
    backupRoot,
    tarPath,
    firebaseFullRawSha256: fullRawHash,
    firebaseRootNodes: Object.keys(collectionManifest.firebaseRootNodes),
    storedDataKeyCount: Object.keys(collectionManifest.storedDataKeys).length,
    products: {
      rawArrayLength: productManifest.rawArrayLength,
      nullSlotCount: productManifest.nullSlotCount,
      nonNullProductCount: productManifest.nonNullProductCount,
      uniqueProductIds: productManifest.uniqueProductIds,
      duplicateCount: productManifest.duplicateIds.length
    },
    supabaseTables: collectionManifest.supabaseTables,
    checksumFilesVerified: verifyOut.trim().split('\n').length
  }, null, 2));
}

main().catch((err) => {
  console.error('Backup failed:', err);
  process.exit(1);
});
