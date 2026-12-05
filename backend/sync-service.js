import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * L'EMPREINTE D'EMIL — Unified Dual-Database Synchronization & Durable Outbox Engine
 *
 * Coordinates writes, conflict detection, synchronized deletion tombstones,
 * exponential-backoff retries, and dead-letter recovery across Supabase PostgreSQL
 * and Firebase Realtime Database.
 */

export const SYNC_STORAGE_KEYS = Object.freeze({
  OUTBOX: '_syncOutbox',
  CONFLICTS: '_syncConflicts',
  TOMBSTONES: '_syncTombstones',
  METADATA: '_syncMetadata'
});

const DEFAULT_MAX_ATTEMPTS = 8;
const MAX_BACKOFF_MS = 15 * 60 * 1000;
const BASE_BACKOFF_MS = 1000;
const MAX_PROCESSED_OPS_CACHE = 5000;

export function stableCanonicalJson(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableCanonicalJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys
    .filter((k) => value[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableCanonicalJson(value[k])}`)
    .join(',')}}`;
}

export function computeContentHash(value) {
  return crypto.createHash('sha256').update(stableCanonicalJson(value)).digest('hex');
}

export function computeBackoffMs(attemptCount, baseMs = BASE_BACKOFF_MS, maxMs = MAX_BACKOFF_MS) {
  const exp = Math.max(0, Number(attemptCount || 1) - 1);
  return Math.min(maxMs, Math.round(baseMs * Math.pow(2, exp)));
}

export function sanitizeFirebaseKey(rawKey) {
  return String(rawKey || 'unknown')
    .replace(/[.#$\[\]/]/g, '_')
    .slice(0, 200) || 'unknown';
}

export function createSyncService(options = {}) {
  const getSupa = options.getSupabaseClient || (() => null);
  const getFbDb = options.getFirebaseAdminDb || (() => null);
  const getNow = typeof options.getNow === 'function' ? options.getNow : () => Date.now();
  const baseBackoffMs = Number(options.baseBackoffMs || BASE_BACKOFF_MS);
  const maxBackoffMs = Number(options.maxBackoffMs || MAX_BACKOFF_MS);
  const maxAttemptsDefault = Number(options.maxAttempts || DEFAULT_MAX_ATTEMPTS);

  const getActiveSupabaseHost = typeof options.getActiveSupabaseHost === 'function'
    ? options.getActiveSupabaseHost
    : () => {
        const raw = String(process.env.SUPABASE_URL || '').trim().replace(/\/rest\/v1\/?$/i, '').replace(/\/+$/, '');
        if (!raw) return null;
        try {
          return new URL(raw).hostname.toLowerCase();
        } catch {
          return null;
        }
      };

  const syncStateFile = options.syncStateFile === false
    ? null
    : (options.syncStateFile || path.resolve(process.cwd(), 'backend', 'data', 'sync-state.json'));

  let onOutboxOperationCompleted = typeof options.onOutboxOperationCompleted === 'function'
    ? options.onOutboxOperationCompleted
    : null;

  const state = {
    outbox: new Map(),
    conflicts: new Map(),
    tombstones: new Map(),
    metadata: new Map(),
    processedOpIds: new Map(),
    processedIdempotencyKeys: new Map(),
    lastSuccessfulSyncAt: null,
    lastSupabaseHost: null
  };

  // Load persisted local sync state if present (cache & dev/test durability)
  if (syncStateFile) {
    try {
      const raw = fsSync.readFileSync(syncStateFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed.outbox || {})) state.outbox.set(k, v);
        for (const [k, v] of Object.entries(parsed.conflicts || {})) state.conflicts.set(k, v);
        for (const [k, v] of Object.entries(parsed.tombstones || {})) state.tombstones.set(k, v);
        for (const [k, v] of Object.entries(parsed.metadata || {})) state.metadata.set(k, v);
        for (const [k, v] of Object.entries(parsed.processedIdempotencyKeys || {})) state.processedIdempotencyKeys.set(k, v);
        if (parsed.lastSuccessfulSyncAt) state.lastSuccessfulSyncAt = parsed.lastSuccessfulSyncAt;
        if (parsed.lastSupabaseHost) state.lastSupabaseHost = String(parsed.lastSupabaseHost).toLowerCase();
      }
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        console.warn('[Sync] Lecture état local ignorée:', err.message);
      }
    }
  }

  let persistMutex = Promise.resolve();
  function withPersistLock(fn) {
    const run = persistMutex.then(() => fn());
    persistMutex = run.catch(() => {});
    return run;
  }

  const instanceLockId = `inst_${process.pid}_${crypto.randomBytes(4).toString('hex')}`;
  const entityLocks = new Map();
  function withEntityLock(eKey, fn) {
    const key = String(eKey || 'global');
    const prev = entityLocks.get(key) || Promise.resolve();
    const next = prev.then(() => fn());
    const tail = next.catch(() => {});
    entityLocks.set(key, tail);
    tail.finally(() => {
      if (entityLocks.get(key) === tail) {
        entityLocks.delete(key);
      }
    });
    return next;
  }

  async function withDistributedEntityLock(eKey, fn) {
    const fbDb = getFbDb();
    if (!fbDb || typeof fbDb.ref !== 'function') {
      return fn();
    }
    const lockPath = `storedData/_syncLocks/${sanitizeFirebaseKey(eKey)}`;
    const lockRef = fbDb.ref(lockPath);
    const lockUntil = getNow() + 15_000;
    let acquired = false;
    try {
      if (typeof lockRef.transaction === 'function') {
        const res = await lockRef.transaction((current) => {
          const now = getNow();
          if (current && current.holder && current.holder !== instanceLockId && Number(current.expiresAt || 0) > now) {
            return undefined; // Abort transaction when held by another live worker
          }
          return { holder: instanceLockId, expiresAt: lockUntil, acquiredAt: now };
        }).catch(() => null);
        acquired = Boolean(res?.committed);
      } else if (typeof lockRef.once === 'function' && typeof lockRef.set === 'function') {
        const snap = await lockRef.once('value').catch(() => null);
        const current = snap?.val?.();
        const now = getNow();
        if (!current || !current.holder || current.holder === instanceLockId || Number(current.expiresAt || 0) <= now) {
          await lockRef.set({ holder: instanceLockId, expiresAt: lockUntil, acquiredAt: now }).catch(() => {});
          acquired = true;
        }
      }
    } catch {
      // Non-fatal: proceed under local entity lock if Firebase lock endpoint is down
    }

    try {
      return await fn();
    } finally {
      if (acquired) {
        try {
          if (typeof lockRef.remove === 'function') {
            await lockRef.remove().catch(() => {});
          } else if (typeof lockRef.set === 'function') {
            await lockRef.set(null).catch(() => {});
          }
        } catch {
          // Best-effort lock release
        }
      }
    }
  }

  async function hydrateEntityMetadata(eKey, collectionName, recordId, fallbackMeta) {
    let best = { ...fallbackMeta };
    const supa = getSupa();
    const fbDb = getFbDb();

    const mergeRemote = (remote) => {
      if (!remote || typeof remote !== 'object') return;
      const remoteSupa = Number(remote.supabaseVersion ?? remote.supabase_version ?? 0) || 0;
      const remoteFb = Number(remote.firebaseVersion ?? remote.firebase_version ?? 0) || 0;
      const remoteVer = Number(remote.version ?? Math.max(remoteSupa, remoteFb)) || 0;
      best = {
        ...best,
        supabaseVersion: Math.max(Number(best.supabaseVersion || 0), remoteSupa),
        firebaseVersion: Math.max(Number(best.firebaseVersion || 0), remoteFb),
        version: Math.max(Number(best.version || 0), remoteVer, remoteSupa, remoteFb),
        lastOpId: best.lastOpId || remote.lastOpId || remote.last_op_id || null,
        lastSource: best.lastSource || remote.lastSource || remote.last_source || null,
        contentHash: best.contentHash || remote.contentHash || remote.content_hash || null,
        lastSyncedAt: best.lastSyncedAt || remote.lastSyncedAt || remote.last_synced_at || null
      };
    };

    if (fbDb && typeof fbDb.ref === 'function') {
      try {
        const snap = await fbDb.ref(`storedData/${SYNC_STORAGE_KEYS.METADATA}/${sanitizeFirebaseKey(eKey)}`).once('value');
        mergeRemote(snap?.val?.());
      } catch {
        // Non-fatal
      }
    }

    if (supa && typeof supa.from === 'function') {
      try {
        const q = supa.from('sync_metadata').select('*');
        if (q && typeof q.eq === 'function') {
          const eqQ = q.eq('entity_key', eKey);
          if (eqQ && typeof eqQ.maybeSingle === 'function') {
            const { data } = await eqQ.maybeSingle();
            mergeRemote(data);
          }
        }
      } catch {
        // Non-fatal
      }
    }

    best.collectionName = String(collectionName);
    best.recordId = String(recordId);
    if (best.version > Number(fallbackMeta.version || 0)) {
      state.metadata.set(eKey, best);
    }
    return best;
  }

  async function saveLocalState() {
    if (!syncStateFile) return false;
    await withPersistLock(async () => {
      const dir = path.dirname(syncStateFile);
      await fs.mkdir(dir, { recursive: true });
      const snapshot = {
        outbox: Object.fromEntries(state.outbox.entries()),
        conflicts: Object.fromEntries(state.conflicts.entries()),
        tombstones: Object.fromEntries(state.tombstones.entries()),
        metadata: Object.fromEntries(state.metadata.entries()),
        processedIdempotencyKeys: Object.fromEntries(state.processedIdempotencyKeys.entries()),
        lastSuccessfulSyncAt: state.lastSuccessfulSyncAt,
        lastSupabaseHost: state.lastSupabaseHost || getActiveSupabaseHost() || null
      };
      const tmp = `${syncStateFile}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(snapshot, null, 2), 'utf8');
      await fs.rename(tmp, syncStateFile);
    });
    return true;
  }

  function rememberProcessedOp(opId) {
    if (!opId) return;
    state.processedOpIds.set(opId, getNow());
    if (state.processedOpIds.size > MAX_PROCESSED_OPS_CACHE) {
      const oldestKey = state.processedOpIds.keys().next().value;
      if (oldestKey) state.processedOpIds.delete(oldestKey);
    }
  }

  function rememberIdempotencyKey(key, entry) {
    if (!key) return;
    state.processedIdempotencyKeys.set(String(key), entry);
    if (state.processedIdempotencyKeys.size > MAX_PROCESSED_OPS_CACHE) {
      const oldestKey = state.processedIdempotencyKeys.keys().next().value;
      if (oldestKey) state.processedIdempotencyKeys.delete(oldestKey);
    }
  }

  function entityKeyFor(collectionName, recordId) {
    return `${String(collectionName)}:${String(recordId)}`;
  }

  // Target collection handlers registered by server.js so background retry worker can replay any collection
  const collectionHandlers = new Map();

  function registerCollectionHandler(collectionName, handler) {
    if (!collectionName || !handler) return;
    collectionHandlers.set(String(collectionName), handler);
  }

  async function persistOutboxItem(item) {
    const durability = { supabase: false, firebase: false, local: false };
    const enriched = { ...item, durability };
    state.outbox.set(item.operationId, enriched);
    try {
      durability.local = Boolean(await saveLocalState());
    } catch {
      durability.local = false;
    }

    const supa = getSupa();
    const fbDb = getFbDb();

    if (supa) {
      try {
        const res = await supa.from('sync_outbox').upsert({
          operation_id: item.operationId,
          idempotency_key: item.idempotencyKey,
          collection_name: item.collectionName,
          record_id: item.recordId,
          operation_type: item.operationType,
          payload: item.payload ?? {},
          source_system: item.sourceSystem,
          target_system: item.targetSystem,
          version: Number(item.version || 1),
          status: item.status,
          attempt_count: Number(item.attemptCount || 0),
          max_attempts: Number(item.maxAttempts || maxAttemptsDefault),
          last_error: item.lastError || null,
          next_retry_at: item.nextRetryAt || new Date(getNow()).toISOString(),
          created_at: item.createdAt,
          updated_at: item.updatedAt,
          resolved_at: item.resolvedAt || null,
          metadata: item.metadata || {}
        }, { onConflict: 'operation_id' });
        if (res && res.error) {
          throw new Error(res.error.message || 'sync_outbox upsert error');
        }
        durability.supabase = true;
      } catch {
        // Surviving DB or local state preserves outbox even when Supabase is down
      }
    }

    if (fbDb) {
      try {
        await fbDb.ref(`storedData/${SYNC_STORAGE_KEYS.OUTBOX}/${sanitizeFirebaseKey(item.operationId)}`).set({
          ...enriched,
          durability: { ...durability, firebase: true }
        });
        durability.firebase = true;
      } catch {
        // Surviving DB or local state preserves outbox even when Firebase is down
      }
    }

    enriched.durability = durability;
    state.outbox.set(item.operationId, enriched);
    if (syncStateFile) {
      await saveLocalState().catch(() => {});
    }
    return enriched;
  }

  async function persistMetadataItem(meta) {
    state.metadata.set(meta.entityKey, meta);
    await saveLocalState().catch(() => {});

    const supa = getSupa();
    const fbDb = getFbDb();

    if (supa) {
      try {
        await supa.from('sync_metadata').upsert({
          entity_key: meta.entityKey,
          collection_name: meta.collectionName,
          record_id: meta.recordId,
          supabase_version: Number(meta.supabaseVersion || 0),
          firebase_version: Number(meta.firebaseVersion || 0),
          last_source: meta.lastSource || null,
          last_op_id: meta.lastOpId || null,
          content_hash: meta.contentHash || null,
          last_synced_at: meta.lastSyncedAt || null,
          updated_at: meta.updatedAt
        }, { onConflict: 'entity_key' });
      } catch {
        // Ignore if table not yet migrated
      }
    }

    if (fbDb) {
      try {
        await fbDb.ref(`storedData/${SYNC_STORAGE_KEYS.METADATA}/${sanitizeFirebaseKey(meta.entityKey)}`).set(meta);
      } catch {
        // Non-fatal
      }
    }
  }

  async function persistConflictItem(conflict) {
    state.conflicts.set(conflict.id, conflict);
    await saveLocalState().catch(() => {});

    const supa = getSupa();
    const fbDb = getFbDb();

    if (supa) {
      try {
        await supa.from('sync_conflicts').upsert({
          id: conflict.id,
          collection_name: conflict.collectionName,
          record_id: conflict.recordId,
          source_system: conflict.sourceSystem,
          target_system: conflict.targetSystem,
          source_version: Number(conflict.sourceVersion || 0),
          target_version: Number(conflict.targetVersion || 0),
          source_payload: conflict.sourcePayload ?? {},
          target_payload: conflict.targetPayload ?? {},
          diff_summary: conflict.diffSummary || [],
          reason: conflict.reason,
          status: conflict.status,
          resolved_payload: conflict.resolvedPayload || null,
          resolved_by: conflict.resolvedBy || null,
          resolved_at: conflict.resolvedAt || null,
          created_at: conflict.createdAt,
          updated_at: conflict.updatedAt
        }, { onConflict: 'id' });
      } catch {
        // Non-fatal
      }
    }

    if (fbDb) {
      try {
        await fbDb.ref(`storedData/${SYNC_STORAGE_KEYS.CONFLICTS}/${sanitizeFirebaseKey(conflict.id)}`).set(conflict);
      } catch {
        // Non-fatal
      }
    }
  }

  async function persistTombstoneItem(tombstone) {
    const tKey = entityKeyFor(tombstone.collectionName, tombstone.recordId);
    state.tombstones.set(tKey, tombstone);
    await saveLocalState().catch(() => {});

    const supa = getSupa();
    const fbDb = getFbDb();

    if (supa) {
      try {
        await supa.from('sync_tombstones').upsert({
          id: tombstone.id,
          collection_name: tombstone.collectionName,
          record_id: tombstone.recordId,
          deleted_by: tombstone.deletedBy || 'admin',
          reason: tombstone.reason || null,
          snapshot: tombstone.snapshot ?? {},
          supabase_acked: Boolean(tombstone.supabaseAcked),
          firebase_acked: Boolean(tombstone.firebaseAcked),
          deleted_at: tombstone.deletedAt,
          restored_at: tombstone.restoredAt || null,
          restored_by: tombstone.restoredBy || null
        }, { onConflict: 'collection_name,record_id' });
      } catch {
        // Non-fatal
      }
    }

    if (fbDb) {
      try {
        await fbDb.ref(`storedData/${SYNC_STORAGE_KEYS.TOMBSTONES}/${sanitizeFirebaseKey(tKey)}`).set(tombstone);
      } catch {
        // Non-fatal
      }
    }
  }

  function computeDiffFields(a, b) {
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') {
      return a === b ? [] : ['$value'];
    }
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    const diffs = [];
    for (const k of keys) {
      if (k.startsWith('_sync') || k === 'updatedAt' || k === 'updated_at') continue;
      if (stableCanonicalJson(a[k]) !== stableCanonicalJson(b[k])) {
        diffs.push(k);
      }
    }
    return diffs;
  }

  async function recordConflict({
    id,
    collectionName,
    recordId,
    sourceSystem = 'backend',
    targetSystem = 'supabase',
    sourceVersion = 0,
    targetVersion = 0,
    sourcePayload,
    targetPayload,
    reason = 'CONCURRENT_DIVERGENCE'
  }) {
    const nowIso = new Date(getNow()).toISOString();
    const conflict = {
      id: id || `cnf_${getNow()}_${crypto.randomBytes(4).toString('hex')}`,
      collectionName: String(collectionName),
      recordId: String(recordId),
      sourceSystem: String(sourceSystem),
      targetSystem: String(targetSystem),
      sourceVersion: Number(sourceVersion || 0),
      targetVersion: Number(targetVersion || 0),
      sourcePayload: sourcePayload ?? null,
      targetPayload: targetPayload ?? null,
      diffSummary: computeDiffFields(sourcePayload, targetPayload),
      reason: String(reason),
      status: 'open',
      resolvedPayload: null,
      resolvedBy: null,
      resolvedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    await persistConflictItem(conflict);
    return conflict;
  }

  function isTombstoned(collectionName, recordId) {
    const entry = state.tombstones.get(entityKeyFor(collectionName, recordId));
    return Boolean(entry && !entry.restoredAt);
  }

  /**
   * Core dual-write entrypoint for any collection/entity mutation.
   * Executes against Supabase + Firebase (and optional local handler),
   * prevents sync loops, checks version conflicts, and persists durable outbox
   * entries whenever one target fails.
   */
  async function executeDualWriteLocked({
    collectionName,
    recordId,
    operationType = 'upsert',
    payload,
    sourceSystem = 'backend',
    actor = 'system',
    expectedVersion = null,
    idempotencyKey = null,
    syncMeta = null,
    targetMode = 'both', // 'both' | 'supabase' | 'firebase'
    applySupabase = null,
    applyFirebase = null,
    rollbackFirebase = null,
    applyLocal = null,
    allowTombstoneOverride = false
  }) {
    const nowMs = getNow();
    const nowIso = new Date(nowMs).toISOString();
    const eKey = entityKeyFor(collectionName, recordId);
    const localMeta = state.metadata.get(eKey) || {
      entityKey: eKey,
      collectionName: String(collectionName),
      recordId: String(recordId),
      supabaseVersion: 0,
      firebaseVersion: 0,
      version: 0,
      lastSource: null,
      lastOpId: null,
      contentHash: null,
      lastSyncedAt: null,
      updatedAt: nowIso
    };
    const currentMeta = await hydrateEntityMetadata(eKey, collectionName, recordId, localMeta);

    const incomingOpId = syncMeta?.syncOpId || null;
    const incomingHash = computeContentHash(payload);

    // Loop prevention 1: Already processed exact operationId or identical no-op replay from sync worker
    if (incomingOpId && (state.processedOpIds.has(incomingOpId) || currentMeta.lastOpId === incomingOpId)) {
      return {
        ok: true,
        skippedLoop: true,
        operationId: incomingOpId,
        version: currentMeta.version || Math.max(currentMeta.supabaseVersion, currentMeta.firebaseVersion),
        syncStatus: 'loop-skipped',
        syncState: 'synced'
      };
    }

    // Retry deduplication: if caller supplied an idempotencyKey that already succeeded for this entity, return original result without duplicating
    if (idempotencyKey && state.processedIdempotencyKeys.has(String(idempotencyKey))) {
      const prevIdem = state.processedIdempotencyKeys.get(String(idempotencyKey));
      if (prevIdem && prevIdem.eKey === eKey) {
        return {
          ok: true,
          status: 200,
          deduplicated: true,
          operationId: prevIdem.operationId,
          version: prevIdem.version,
          syncStatus: prevIdem.syncStatus || 'synced',
          syncState: prevIdem.syncState || 'synced',
          persistence: prevIdem.persistence,
          outboxQueued: prevIdem.outboxQueued || []
        };
      }
    }

    // Tombstone guard: prevent background stale syncs from resurrecting a deleted entity
    if (!allowTombstoneOverride && operationType !== 'delete' && operationType !== 'restore' && isTombstoned(collectionName, recordId)) {
      const conflict = await recordConflict({
        collectionName,
        recordId,
        sourceSystem,
        targetSystem: 'tombstone',
        sourceVersion: Number(expectedVersion || 0),
        targetVersion: Number(currentMeta.version || 0),
        sourcePayload: payload,
        targetPayload: state.tombstones.get(eKey)?.snapshot || null,
        reason: 'TOMBSTONE_RESURRECTION_BLOCKED'
      });
      return {
        ok: false,
        status: 409,
        code: 'TOMBSTONE_CONFLICT',
        syncState: 'conflict',
        error: 'Cet enregistrement a été supprimé (tombstone actif). Utilisez la restauration explicite.',
        conflict
      };
    }

    const currentVersion = Number(currentMeta.version || Math.max(currentMeta.supabaseVersion, currentMeta.firebaseVersion) || 0);
    if (expectedVersion !== null && expectedVersion !== undefined && currentVersion > 0 && Number(expectedVersion) !== currentVersion) {
      const conflict = await recordConflict({
        collectionName,
        recordId,
        sourceSystem,
        targetSystem: 'canonical',
        sourceVersion: Number(expectedVersion),
        targetVersion: currentVersion,
        sourcePayload: payload,
        targetPayload: currentMeta.lastPayload || null,
        reason: 'VERSION_MISMATCH'
      });
      return {
        ok: false,
        status: 409,
        code: 'SYNC_CONFLICT',
        syncState: 'conflict',
        error: `Conflit de version sur ${eKey} (attendu v${expectedVersion}, actuel v${currentVersion}).`,
        conflict
      };
    }

    const nextVersion = currentVersion + 1;
    const operationId = incomingOpId || `op_${nowMs}_${crypto.randomBytes(5).toString('hex')}`;
    const effIdempotencyKey = idempotencyKey || `${eKey}:${operationType}:v${nextVersion}:${incomingHash.slice(0, 12)}`;
    rememberProcessedOp(operationId);

    const supaConfigured = Boolean(getSupa() || options.forceSupabaseConfigured);
    const fbConfigured = Boolean(getFbDb() || options.forceFirebaseConfigured);
    const runSupa = Boolean(applySupabase) && (targetMode === 'both' || targetMode === 'supabase') && supaConfigured;
    const runFb = Boolean(applyFirebase) && (targetMode === 'both' || targetMode === 'firebase') && fbConfigured;

    const persistence = {
      supabase: { attempted: runSupa, configured: supaConfigured, ok: false, error: null },
      firebase: { attempted: runFb, configured: fbConfigured, ok: false, error: null },
      local: { attempted: Boolean(applyLocal), ok: false, error: null }
    };

    const tasks = [];
    let supaNonRetryable = false;
    if (runSupa) {
      tasks.push(
        Promise.resolve()
          .then(() => applySupabase({ operationId, version: nextVersion, sourceSystem }))
          .then((res) => {
            persistence.supabase.ok = res !== false;
            if (res && typeof res === 'object' && res.error) {
              persistence.supabase.ok = false;
              persistence.supabase.error = String(res.error);
            }
          })
          .catch((err) => {
            persistence.supabase.ok = false;
            persistence.supabase.error = err?.message || String(err);
            if (err && err.nonRetryable === true) {
              supaNonRetryable = true;
            }
          })
      );
    }
    if (runFb) {
      tasks.push(
        Promise.resolve()
          .then(() => applyFirebase({ operationId, version: nextVersion, sourceSystem }))
          .then((res) => {
            persistence.firebase.ok = res !== false;
            if (res && typeof res === 'object' && res.error) {
              persistence.firebase.ok = false;
              persistence.firebase.error = String(res.error);
            }
          })
          .catch((err) => {
            persistence.firebase.ok = false;
            persistence.firebase.error = err?.message || String(err);
          })
      );
    }

    await Promise.all(tasks);

    if (supaNonRetryable) {
      if (persistence.firebase.ok && typeof rollbackFirebase === 'function') {
        try {
          await rollbackFirebase({ operationId, version: nextVersion, sourceSystem });
          persistence.firebase.ok = false;
          persistence.firebase.rolledBack = true;
        } catch (rbErr) {
          persistence.firebase.rollbackError = rbErr?.message || String(rbErr);
        }
      }
      return {
        ok: false,
        status: 502,
        operationId,
        version: currentVersion,
        syncStatus: 'failed_non_retryable',
        syncState: 'failed',
        error: persistence.supabase.error || 'Écriture Supabase refusée.',
        persistence,
        outboxQueued: []
      };
    }

    // Local store mirror if provided
    if (applyLocal) {
      try {
        await applyLocal({ operationId, version: nextVersion, sourceSystem });
        persistence.local.ok = true;
      } catch (err) {
        persistence.local.error = err?.message || String(err);
      }
    }

    const outboxQueued = [];
    const activeSupabaseHost = getActiveSupabaseHost();
    if (activeSupabaseHost) {
      state.lastSupabaseHost = activeSupabaseHost;
    }
    const queueFailedTarget = async (targetSystem, errMsg) => {
      const retryAt = new Date(nowMs + computeBackoffMs(1, baseBackoffMs, maxBackoffMs)).toISOString();
      const op = {
        operationId: `${operationId}_${targetSystem}`,
        parentOperationId: operationId,
        idempotencyKey: `${effIdempotencyKey}:${targetSystem}`,
        collectionName: String(collectionName),
        recordId: String(recordId),
        operationType,
        payload: payload ?? null,
        sourceSystem,
        targetSystem,
        version: nextVersion,
        status: 'pending',
        attemptCount: 1,
        maxAttempts: maxAttemptsDefault,
        lastError: errMsg || 'Cible indisponible',
        nextRetryAt: retryAt,
        createdAt: nowIso,
        updatedAt: nowIso,
        resolvedAt: null,
        metadata: {
          actor,
          ...((targetSystem === 'supabase' || targetSystem === 'both') && activeSupabaseHost
            ? { supabaseHost: activeSupabaseHost }
            : {})
        }
      };
      const persistedOp = await persistOutboxItem(op);
      outboxQueued.push(persistedOp);
    };

    if (runSupa && !persistence.supabase.ok) {
      await queueFailedTarget('supabase', persistence.supabase.error);
    }
    if (runFb && !persistence.firebase.ok) {
      await queueFailedTarget('firebase', persistence.firebase.error);
    }

    const anyCloudAttempted = runSupa || runFb;
    const anyCloudSucceeded = persistence.supabase.ok || persistence.firebase.ok;
    const anyDurableSuccess = anyCloudAttempted ? anyCloudSucceeded : persistence.local.ok;

    // Never falsely report success or advance entity version if configured cloud targets all failed (or zero persistence confirmed)
    if (anyCloudAttempted && !anyCloudSucceeded) {
      return {
        ok: false,
        status: 503,
        operationId,
        version: currentVersion,
        syncStatus: 'failed_all_cloud_targets',
        syncState: 'failed',
        error: `Persistance cloud échouée (Supabase: ${persistence.supabase.error || 'n/a'} | Firebase: ${persistence.firebase.error || 'n/a'}).`,
        persistence,
        outboxQueued
      };
    }

    if (!anyDurableSuccess) {
      return {
        ok: false,
        status: 503,
        operationId,
        version: currentVersion,
        syncStatus: 'unavailable',
        syncState: 'failed',
        error: 'Aucun stockage persistant n’a confirmé l’enregistrement.',
        persistence,
        outboxQueued
      };
    }

    if (anyCloudSucceeded) {
      state.lastSuccessfulSyncAt = nowIso;
    }

    const syncStatus = outboxQueued.length > 0
      ? 'degraded_outbox_queued'
      : (persistence.supabase.ok && persistence.firebase.ok
          ? 'synced'
          : (anyCloudSucceeded ? 'single_cloud_synced' : 'local_only'));

    const syncState = outboxQueued.length > 0
      ? 'accepted_pending_sync'
      : (persistence.supabase.ok && persistence.firebase.ok ? 'synced' : 'accepted_pending_sync');

    if (idempotencyKey) {
      rememberIdempotencyKey(idempotencyKey, {
        eKey,
        operationId,
        version: nextVersion,
        syncStatus,
        syncState,
        persistence,
        outboxQueued,
        payloadHash: incomingHash,
        savedAt: nowIso
      });
    }

    await persistMetadataItem({
      entityKey: eKey,
      collectionName: String(collectionName),
      recordId: String(recordId),
      supabaseVersion: persistence.supabase.ok ? nextVersion : currentMeta.supabaseVersion,
      firebaseVersion: persistence.firebase.ok ? nextVersion : currentMeta.firebaseVersion,
      version: nextVersion,
      lastSource: actor || sourceSystem,
      lastOpId: operationId,
      contentHash: incomingHash,
      lastPayload: payload ?? null,
      lastSyncedAt: (persistence.supabase.ok && persistence.firebase.ok) ? nowIso : currentMeta.lastSyncedAt,
      updatedAt: nowIso
    });

    return {
      ok: true,
      status: 200,
      operationId,
      version: nextVersion,
      syncStatus,
      syncState,
      persistence,
      outboxQueued
    };
  }

  async function executeDualWrite(params) {
    const eKey = entityKeyFor(params.collectionName, params.recordId);
    return withEntityLock(eKey, () => withDistributedEntityLock(eKey, () => executeDualWriteLocked(params)));
  }

  async function executeDualDelete({
    collectionName,
    recordId,
    deletedBy = 'admin',
    reason = 'admin_delete',
    snapshot = null,
    applySupabaseDelete = null,
    applyFirebaseDelete = null,
    applyLocalDelete = null
  }) {
    const eKey = entityKeyFor(collectionName, recordId);
    return withEntityLock(eKey, () => withDistributedEntityLock(eKey, async () => {
      const nowIso = new Date(getNow()).toISOString();
      const tombstoneId = `tmb_${getNow()}_${crypto.randomBytes(4).toString('hex')}`;
      const tombstone = {
        id: tombstoneId,
        collectionName: String(collectionName),
        recordId: String(recordId),
        deletedBy: String(deletedBy),
        reason: String(reason),
        snapshot: snapshot ?? {},
        supabaseAcked: false,
        firebaseAcked: false,
        deletedAt: nowIso,
        restoredAt: null,
        restoredBy: null
      };

      await persistTombstoneItem(tombstone);

      const result = await executeDualWriteLocked({
        collectionName,
        recordId,
        operationType: 'delete',
        payload: { tombstoneId, reason, snapshot },
        sourceSystem: 'backend',
        actor: deletedBy,
        allowTombstoneOverride: true,
        applySupabase: applySupabaseDelete,
        applyFirebase: applyFirebaseDelete,
        applyLocal: applyLocalDelete
      });

      tombstone.supabaseAcked = Boolean(result.persistence?.supabase?.ok || !result.persistence?.supabase?.attempted);
      tombstone.firebaseAcked = Boolean(result.persistence?.firebase?.ok || !result.persistence?.firebase?.attempted);
      await persistTombstoneItem(tombstone);

      return {
        ...result,
        tombstone
      };
    }));
  }

  async function restoreTombstone(collectionName, recordId, { actor = 'admin' } = {}) {
    const eKey = entityKeyFor(collectionName, recordId);
    const tombstone = state.tombstones.get(eKey);
    if (!tombstone) {
      return { ok: false, status: 404, error: 'Tombstone introuvable.' };
    }
    const handler = collectionHandlers.get(String(collectionName));
    if (!handler || typeof handler.upsert !== 'function') {
      return { ok: false, status: 501, error: `Aucun gestionnaire de restauration pour ${collectionName}.` };
    }

    const nowIso = new Date(getNow()).toISOString();
    tombstone.restoredAt = nowIso;
    tombstone.restoredBy = actor;
    await persistTombstoneItem(tombstone);

    const writeRes = await handler.upsert(recordId, tombstone.snapshot, {
      actor,
      sourceSystem: 'tombstone-restore',
      allowTombstoneOverride: true
    });
    return {
      ok: Boolean(writeRes?.ok),
      status: writeRes?.status || 200,
      tombstone,
      sync: writeRes
    };
  }

  async function processOutboxOperation(op) {
    const eKey = entityKeyFor(op.collectionName, op.recordId);
    return withEntityLock(eKey, () => withDistributedEntityLock(eKey, async () => {
      const handler = collectionHandlers.get(String(op.collectionName));
      if (!handler) {
        const errMsg = `Aucun handler enregistré pour la collection '${op.collectionName}'.`;
        const attempts = Number(op.attemptCount || 0) + 1;
        const isDead = attempts >= Number(op.maxAttempts || maxAttemptsDefault);
        const updated = {
          ...op,
          attemptCount: attempts,
          status: isDead ? 'dead_letter' : 'pending',
          lastError: errMsg,
          nextRetryAt: isDead ? null : new Date(getNow() + computeBackoffMs(attempts, baseBackoffMs, maxBackoffMs)).toISOString(),
          updatedAt: new Date(getNow()).toISOString()
        };
        await persistOutboxItem(updated);
        return updated;
      }

      const localMeta = state.metadata.get(eKey) || {
        entityKey: eKey,
        collectionName: op.collectionName,
        recordId: op.recordId,
        supabaseVersion: 0,
        firebaseVersion: 0,
        version: 0
      };
      const currentMeta = await hydrateEntityMetadata(eKey, op.collectionName, op.recordId, localMeta);
      const targetCurrentVersion = op.targetSystem === 'supabase'
        ? Number(currentMeta.supabaseVersion || 0)
        : (op.targetSystem === 'firebase'
            ? Number(currentMeta.firebaseVersion || 0)
            : Number(currentMeta.version || 0));
      const opVersion = Number(op.version || 1);

      if (targetCurrentVersion >= opVersion && opVersion > 0) {
        const doneIso = new Date(getNow()).toISOString();
        const superseded = {
          ...op,
          status: 'completed',
          lastError: null,
          resolvedAt: doneIso,
          updatedAt: doneIso,
          metadata: {
            ...(op.metadata || {}),
            superseded: true,
            supersededAt: doneIso,
            targetVersion: targetCurrentVersion
          }
        };
        await persistOutboxItem(superseded);
        return superseded;
      }

      const processingOp = {
        ...op,
        status: 'processing',
        updatedAt: new Date(getNow()).toISOString()
      };
      await persistOutboxItem(processingOp);

      try {
        if (op.operationType === 'delete') {
          if (op.targetSystem === 'supabase' && handler.deleteSupabase) {
            await handler.deleteSupabase(op.recordId, op.payload, { operationId: op.operationId, version: op.version });
          } else if (op.targetSystem === 'firebase' && handler.deleteFirebase) {
            await handler.deleteFirebase(op.recordId, op.payload, { operationId: op.operationId, version: op.version });
          }
        } else {
          if (op.targetSystem === 'supabase' && handler.upsertSupabase) {
            await handler.upsertSupabase(op.recordId, op.payload, { operationId: op.operationId, version: op.version });
          } else if (op.targetSystem === 'firebase' && handler.upsertFirebase) {
            await handler.upsertFirebase(op.recordId, op.payload, { operationId: op.operationId, version: op.version });
          }
        }

      const doneIso = new Date(getNow()).toISOString();
      const completed = {
        ...op,
        status: 'completed',
        lastError: null,
        resolvedAt: doneIso,
        updatedAt: doneIso
      };
      state.lastSuccessfulSyncAt = doneIso;
      await persistOutboxItem(completed);

      // Update tombstone ack if this was a pending delete
      if (op.operationType === 'delete') {
        const tKey = entityKeyFor(op.collectionName, op.recordId);
        const tomb = state.tombstones.get(tKey);
        if (tomb) {
          if (op.targetSystem === 'supabase') tomb.supabaseAcked = true;
          if (op.targetSystem === 'firebase') tomb.firebaseAcked = true;
          await persistTombstoneItem(tomb);
        }
      }

      // Update sync metadata version for target
      const eKey = entityKeyFor(op.collectionName, op.recordId);
      const existingMeta = state.metadata.get(eKey) || {
        entityKey: eKey,
        collectionName: op.collectionName,
        recordId: op.recordId,
        supabaseVersion: 0,
        firebaseVersion: 0,
        version: Number(op.version || 1)
      };
      if (op.targetSystem === 'supabase') {
        existingMeta.supabaseVersion = Math.max(Number(existingMeta.supabaseVersion || 0), Number(op.version || 1));
      }
      if (op.targetSystem === 'firebase') {
        existingMeta.firebaseVersion = Math.max(Number(existingMeta.firebaseVersion || 0), Number(op.version || 1));
      }
      existingMeta.lastSyncedAt = doneIso;
      existingMeta.updatedAt = doneIso;
      await persistMetadataItem(existingMeta);
      if (onOutboxOperationCompleted) {
        try { await onOutboxOperationCompleted(completed); } catch (_) {}
      }

      return completed;
    } catch (err) {
      const attempts = Number(op.attemptCount || 0) + 1;
      const isDead = attempts >= Number(op.maxAttempts || maxAttemptsDefault);
      const nowIso = new Date(getNow()).toISOString();
      const nextRetryAt = isDead
        ? null
        : new Date(getNow() + computeBackoffMs(attempts, baseBackoffMs, maxBackoffMs)).toISOString();

      const failed = {
        ...op,
        attemptCount: attempts,
        status: isDead ? 'dead_letter' : 'pending',
        lastError: String(err?.message || err || 'Retry échoué').slice(0, 1000),
        nextRetryAt,
        updatedAt: nowIso
      };
      await persistOutboxItem(failed);
      return failed;
    }
    }));
  }

  async function processOutboxBatch({ forceRetryOpId = null, includeDeadLetter = false, includeFuturePending = false, allowQuarantined = false, limit = 25 } = {}) {
    const nowMs = getNow();
    const results = [];

    if (forceRetryOpId) {
      const targetOp = state.outbox.get(forceRetryOpId);
      if (!targetOp) return { processed: 0, results: [], notFound: true };
      if (targetOp.status === 'quarantined' && !allowQuarantined) {
        return {
          processed: 0,
          results: [],
          blockedQuarantined: true,
          error: 'Opération en quarantaine : utilisez releaseQuarantinedOutbox avant de relancer.'
        };
      }
      const res = await processOutboxOperation({ ...targetOp, status: 'pending' });
      return { processed: 1, results: [res] };
    }

    const candidates = [...state.outbox.values()]
      .filter((op) => {
        if (!op) return false;
        if (op.status === 'pending') {
          return includeFuturePending || !op.nextRetryAt || Date.parse(op.nextRetryAt) <= nowMs;
        }
        if (includeDeadLetter && op.status === 'dead_letter') {
          return true;
        }
        return false;
      })
      .sort((a, b) => Date.parse(a.createdAt || 0) - Date.parse(b.createdAt || 0))
      .slice(0, limit);

    for (const op of candidates) {
      results.push(await processOutboxOperation(op));
    }

    return { processed: results.length, results };
  }

  async function recoverPendingOutbox() {
    const supa = getSupa();
    const fbDb = getFbDb();
    const activeSupabaseHost = getActiveSupabaseHost();
    const previousSupabaseHost = state.lastSupabaseHost ? String(state.lastSupabaseHost).toLowerCase() : null;
    const allowLegacyReplay = Boolean(
      options.allowLegacyOutboxReplay || process.env.SYNC_ALLOW_LEGACY_OUTBOX_REPLAY === 'true'
    );
    const firebaseOutboxOps = new Set();
    const rawRecoveredStatuses = new Map();

    for (const [k, existingOp] of state.outbox.entries()) {
      if (existingOp && existingOp.status) {
        rawRecoveredStatuses.set(k, existingOp.status);
      }
    }

    if (supa) {
      try {
        const { data } = await supa
          .from('sync_outbox')
          .select('*')
          .in('status', ['pending', 'processing', 'dead_letter', 'quarantined']);
        if (Array.isArray(data)) {
          for (const row of data) {
            const existing = state.outbox.get(row.operation_id);
            rawRecoveredStatuses.set(row.operation_id, row.status);
            const normalized = {
              operationId: row.operation_id,
              idempotencyKey: row.idempotency_key,
              collectionName: row.collection_name,
              recordId: row.record_id,
              operationType: row.operation_type,
              payload: row.payload,
              sourceSystem: row.source_system,
              targetSystem: row.target_system,
              version: Number(row.version || 1),
              status: row.status === 'processing' ? 'pending' : row.status,
              attemptCount: Number(row.attempt_count || 0),
              maxAttempts: Number(row.max_attempts || maxAttemptsDefault),
              lastError: row.last_error,
              nextRetryAt: row.next_retry_at,
              createdAt: row.created_at,
              updatedAt: row.updated_at,
              resolvedAt: row.resolved_at,
              metadata: row.metadata || {}
            };
            if (!existing || Date.parse(normalized.updatedAt || 0) >= Date.parse(existing.updatedAt || 0)) {
              state.outbox.set(normalized.operationId, normalized);
            }
          }
        }
      } catch {
        // Ignore if table not ready yet
      }
    }

    if (fbDb) {
      try {
        const [outboxSnap, conflictSnap, tombstoneSnap] = await Promise.all([
          fbDb.ref(`storedData/${SYNC_STORAGE_KEYS.OUTBOX}`).once('value'),
          fbDb.ref(`storedData/${SYNC_STORAGE_KEYS.CONFLICTS}`).once('value'),
          fbDb.ref(`storedData/${SYNC_STORAGE_KEYS.TOMBSTONES}`).once('value')
        ]);
        const fbOutbox = outboxSnap.val() || {};
        for (const item of Object.values(fbOutbox)) {
          if (!item || !item.operationId) continue;
          firebaseOutboxOps.add(item.operationId);
          rawRecoveredStatuses.set(item.operationId, item.status || 'pending');
          const existing = state.outbox.get(item.operationId);
          const candidate = {
            ...item,
            status: item.status === 'processing' ? 'pending' : item.status
          };
          if (!existing || Date.parse(candidate.updatedAt || 0) >= Date.parse(existing.updatedAt || 0)) {
            state.outbox.set(candidate.operationId, candidate);
          }
        }
        const fbConflicts = conflictSnap.val() || {};
        for (const c of Object.values(fbConflicts)) {
          if (c && c.id && !state.conflicts.has(c.id)) state.conflicts.set(c.id, c);
        }
        const fbTombs = tombstoneSnap.val() || {};
        for (const t of Object.values(fbTombs)) {
          if (t && t.collectionName && t.recordId) {
            const tKey = entityKeyFor(t.collectionName, t.recordId);
            if (!state.tombstones.has(tKey)) state.tombstones.set(tKey, t);
          }
        }
      } catch {
        // Non-fatal
      }
    }

    // Requeue any stuck in-flight operations, BUT quarantine legacy/cross-project Supabase ops instead of blindly replaying
    const quarantinedItems = [];
    const nowIso = new Date(getNow()).toISOString();
    for (const [k, op] of state.outbox.entries()) {
      if (!op) continue;
      const originalStatus = rawRecoveredStatuses.get(k) || op.status;
      const isPendingOrProcessing = op.status === 'pending' || op.status === 'processing';
      const targetsSupabase = op.targetSystem === 'supabase' || op.targetSystem === 'both';

      if (isPendingOrProcessing && targetsSupabase && activeSupabaseHost && !allowLegacyReplay) {
        const opHost = op.metadata?.supabaseHost ? String(op.metadata.supabaseHost).toLowerCase() : null;
        let quarantineReason = null;
        if (opHost && opHost !== activeSupabaseHost) {
          quarantineReason = `TARGET_HOST_MISMATCH (${opHost} -> ${activeSupabaseHost})`;
        } else if (!opHost && previousSupabaseHost && previousSupabaseHost !== activeSupabaseHost) {
          quarantineReason = `SUPABASE_PROJECT_SWITCH (${previousSupabaseHost} -> ${activeSupabaseHost})`;
        } else if (!opHost && firebaseOutboxOps.has(op.operationId)) {
          quarantineReason = `LEGACY_FIREBASE_OUTBOX_UNTAGGED (cible active: ${activeSupabaseHost})`;
        }

        if (quarantineReason) {
          const quarantinedOp = {
            ...op,
            status: 'quarantined',
            updatedAt: nowIso,
            metadata: {
              ...(op.metadata || {}),
              quarantined: true,
              quarantinedAt: nowIso,
              originalStatus,
              quarantineReason,
              expectedSupabaseHost: activeSupabaseHost,
              sourceSupabaseHost: opHost || previousSupabaseHost || 'legacy_untagged'
            }
          };
          state.outbox.set(k, quarantinedOp);
          quarantinedItems.push(quarantinedOp);
          continue;
        }
      }

      if (op.status === 'processing') {
        state.outbox.set(k, { ...op, status: 'pending', updatedAt: nowIso });
      }
    }

    for (const qItem of quarantinedItems) {
      await persistOutboxItem(qItem).catch(() => {});
    }
    if (quarantinedItems.length > 0) {
      console.warn(
        `[Sync] ${quarantinedItems.length} opération(s) outbox placée(s) en quarantaine réversible (aucun rejeu aveugle vers ${activeSupabaseHost}).`
      );
    }
    if (activeSupabaseHost) {
      state.lastSupabaseHost = activeSupabaseHost;
    }
    await saveLocalState().catch(() => {});
    return { quarantinedCount: quarantinedItems.length, activeSupabaseHost };
  }

  async function releaseQuarantinedOutbox({ operationId = null, releaseAll = false, actor = 'admin' } = {}) {
    if (!operationId && !releaseAll) {
      return {
        ok: false,
        status: 400,
        error: 'Spécifiez operationId ou releaseAll: true pour libérer la quarantaine de façon contrôlée.'
      };
    }
    const activeSupabaseHost = getActiveSupabaseHost();
    const nowIso = new Date(getNow()).toISOString();
    const targets = [...state.outbox.values()].filter((op) => {
      if (!op || op.status !== 'quarantined') return false;
      if (operationId) return op.operationId === operationId;
      return Boolean(releaseAll);
    });
    if (operationId && targets.length === 0) {
      return { ok: false, status: 404, error: 'Opération en quarantaine introuvable.' };
    }
    const released = [];
    for (const op of targets) {
      const updated = {
        ...op,
        status: 'pending',
        nextRetryAt: nowIso,
        updatedAt: nowIso,
        metadata: {
          ...(op.metadata || {}),
          quarantined: false,
          releasedFromQuarantineAt: nowIso,
          releasedBy: actor,
          ...(activeSupabaseHost ? { supabaseHost: activeSupabaseHost } : {})
        }
      };
      await persistOutboxItem(updated);
      released.push(updated);
    }
    return { ok: true, releasedCount: released.length, items: released };
  }

  async function resolveConflict(conflictId, { strategy = 'keep_source', mergedPayload = null, actor = 'admin' } = {}) {
    const conflict = state.conflicts.get(conflictId);
    if (!conflict) {
      return { ok: false, status: 404, error: 'Conflit introuvable.' };
    }
    if (conflict.status !== 'open') {
      return { ok: false, status: 409, error: 'Conflit déjà résolu.', conflict };
    }

    let chosenPayload = null;
    let nextStatus = 'resolved_keep_source';
    if (strategy === 'keep_source') {
      chosenPayload = conflict.sourcePayload;
      nextStatus = 'resolved_keep_source';
    } else if (strategy === 'keep_target') {
      chosenPayload = conflict.targetPayload;
      nextStatus = 'resolved_keep_target';
    } else if (strategy === 'merge') {
      chosenPayload = mergedPayload ?? conflict.sourcePayload;
      nextStatus = 'resolved_merged';
    } else if (strategy === 'dismiss') {
      nextStatus = 'dismissed';
    } else {
      return { ok: false, status: 400, error: 'Stratégie de résolution invalide.' };
    }

    let applyResult = null;
    if (strategy !== 'dismiss') {
      const handler = collectionHandlers.get(conflict.collectionName);
      if (handler && typeof handler.upsert === 'function') {
        applyResult = await handler.upsert(conflict.recordId, chosenPayload, {
          actor,
          sourceSystem: `conflict-resolution:${strategy}`,
          allowTombstoneOverride: true
        });
        if (!applyResult?.ok) {
          return {
            ok: false,
            status: applyResult?.status || 503,
            error: applyResult?.error || 'Impossible d’appliquer la résolution du conflit aux bases.'
          };
        }
      }
    }

    const resolvedAt = new Date(getNow()).toISOString();
    const updated = {
      ...conflict,
      status: nextStatus,
      resolvedPayload: chosenPayload,
      resolvedBy: actor,
      resolvedAt,
      updatedAt: resolvedAt
    };
    await persistConflictItem(updated);
    return { ok: true, conflict: updated, applyResult };
  }

  function getStatusSummary() {
    const outboxList = [...state.outbox.values()];
    const conflictList = [...state.conflicts.values()];
    const tombstoneList = [...state.tombstones.values()];

    return {
      outbox: {
        total: outboxList.length,
        pending: outboxList.filter((o) => o.status === 'pending').length,
        processing: outboxList.filter((o) => o.status === 'processing').length,
        deadLetter: outboxList.filter((o) => o.status === 'dead_letter').length,
        quarantined: outboxList.filter((o) => o.status === 'quarantined').length,
        completed: outboxList.filter((o) => o.status === 'completed').length
      },
      conflicts: {
        total: conflictList.length,
        open: conflictList.filter((c) => c.status === 'open').length,
        resolved: conflictList.filter((c) => c.status !== 'open').length
      },
      tombstones: {
        total: tombstoneList.length,
        active: tombstoneList.filter((t) => !t.restoredAt).length,
        pendingAck: tombstoneList.filter((t) => !t.restoredAt && (!t.supabaseAcked || !t.firebaseAcked)).length
      },
      activeSupabaseHost: getActiveSupabaseHost(),
      lastSupabaseHost: state.lastSupabaseHost || null,
      lastSuccessfulSyncAt: state.lastSuccessfulSyncAt
    };
  }

  function listOutbox({ status = null, limit = 100 } = {}) {
    return [...state.outbox.values()]
      .filter((o) => !status || o.status === status)
      .sort((a, b) => Date.parse(b.updatedAt || b.createdAt || 0) - Date.parse(a.updatedAt || a.createdAt || 0))
      .slice(0, limit);
  }

  function listConflicts({ status = null, limit = 100 } = {}) {
    return [...state.conflicts.values()]
      .filter((c) => !status || c.status === status)
      .sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0))
      .slice(0, limit);
  }

  function listTombstones({ activeOnly = false, limit = 100 } = {}) {
    return [...state.tombstones.values()]
      .filter((t) => !activeOnly || !t.restoredAt)
      .sort((a, b) => Date.parse(b.deletedAt || 0) - Date.parse(a.deletedAt || 0))
      .slice(0, limit);
  }

  let workerTimer = null;
  function startSyncWorker(intervalMs = 30_000) {
    if (workerTimer) return workerTimer;
    workerTimer = setInterval(() => {
      processOutboxBatch().catch((err) => {
        console.warn('[SyncWorker] Batch error:', err?.message || err);
      });
    }, intervalMs);
    if (typeof workerTimer.unref === 'function') {
      workerTimer.unref();
    }
    return workerTimer;
  }

  function stopSyncWorker() {
    if (workerTimer) {
      clearInterval(workerTimer);
      workerTimer = null;
    }
  }

  function getEntityVersion(collectionName, recordId) {
    const meta = state.metadata.get(entityKeyFor(collectionName, recordId));
    return meta ? Number(meta.version || Math.max(meta.supabaseVersion || 0, meta.firebaseVersion || 0) || 0) : 0;
  }

  function listMetadataMap(collectionName = null) {
    const out = {};
    for (const meta of state.metadata.values()) {
      if (!meta || !meta.recordId) continue;
      if (collectionName && String(meta.collectionName) !== String(collectionName)) continue;
      out[String(meta.recordId)] = Number(meta.version || Math.max(meta.supabaseVersion || 0, meta.firebaseVersion || 0) || 0);
    }
    return out;
  }

  return {
    executeDualWrite,
    executeDualDelete,
    restoreTombstone,
    recordConflict,
    resolveConflict,
    registerCollectionHandler,
    processOutboxBatch,
    recoverPendingOutbox,
    releaseQuarantinedOutbox,
    startSyncWorker,
    stopSyncWorker,
    getStatusSummary,
    listOutbox,
    listConflicts,
    listTombstones,
    isTombstoned,
    getEntityVersion,
    listMetadataMap,
    setOnOutboxOperationCompleted: (fn) => {
      onOutboxOperationCompleted = typeof fn === 'function' ? fn : null;
    },
    computeContentHash,
    computeBackoffMs,
    state
  };
}
