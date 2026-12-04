import crypto from 'node:crypto';
import net from 'node:net';

/**
 * L'EMPREINTE D'EMIL — Hash-Verified Media Audit & Safe Migration Pipeline
 *
 * Inspects Base64 data URIs and external media URLs across products, categories,
 * lookbook, banners, and reviews. Validates MIME + magic bytes, uploads to
 * Supabase Storage, and verifies destination HTTP accessibility and exact SHA-256
 * hash match BEFORE allowing any database reference update.
 */

const MAGIC_CHECKS = {
  'image/jpeg': (buf) => buf.length >= 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF,
  'image/png': (buf) =>
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47 &&
    buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A,
  'image/webp': (buf) =>
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP',
  'image/gif': (buf) =>
    buf.length >= 6 &&
    ['GIF87a', 'GIF89a'].includes(buf.subarray(0, 6).toString('ascii'))
};

export function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function extForMime(mime) {
  if (mime === 'image/png') return 'png';
  if (mime === 'image/webp') return 'webp';
  if (mime === 'image/gif') return 'gif';
  if (mime === 'video/mp4') return 'mp4';
  if (mime === 'video/webm') return 'webm';
  return 'jpg';
}

export function isBlockedInternalUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return true;
    const host = u.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return true;
    if (net.isIP(host)) {
      if (
        host === '127.0.0.1' ||
        host === '::1' ||
        host.startsWith('10.') ||
        host.startsWith('192.168.') ||
        host.startsWith('169.254.') ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(host)
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

export function decodeAndValidateBase64Asset(dataUrl) {
  const str = String(dataUrl || '').trim();
  const match = str.match(/^data:(image\/(?:jpeg|jpg|png|webp|gif));base64,([A-Za-z0-9+/=_-]+)$/i);
  if (!match) {
    return { valid: false, reason: 'Unsupported or malformed base64 image data URI' };
  }
  const mime = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
  const normalizedB64 = match[2].replace(/-/g, '+').replace(/_/g, '/');
  const buffer = Buffer.from(normalizedB64, 'base64');
  if (!buffer.length) {
    return { valid: false, reason: 'Empty decoded image buffer' };
  }
  const magicFn = MAGIC_CHECKS[mime];
  if (magicFn && !magicFn(buffer)) {
    return { valid: false, reason: `Binary magic bytes mismatch for ${mime}` };
  }
  return {
    valid: true,
    mime,
    ext: extForMime(mime),
    buffer,
    byteSize: buffer.length,
    sha256: sha256Hex(buffer)
  };
}

export function sanitizeSegment(value, fallback = 'asset') {
  return (
    String(value || '')
      .trim()
      .replace(/\.\.+/g, '-')
      .replace(/[^a-z0-9._-]+/gi, '-')
      .replace(/^[.-]+|[.-]+$/g, '')
      .slice(0, 64) || fallback
  );
}

export function extractMediaInventoryFromStore({
  storedData = {},
  supabaseProducts = [],
  supabaseLookbook = [],
  activeSupabaseUrl = process.env.SUPABASE_URL || ''
} = {}) {
  let activeSupabaseHost = '';
  try {
    if (activeSupabaseUrl) activeSupabaseHost = new URL(activeSupabaseUrl).hostname.toLowerCase();
  } catch {
    activeSupabaseHost = '';
  }

  const assets = [];
  const pushAsset = (asset) => {
    const val = String(asset.originalUrl || '').trim();
    if (!val) return;
    const isBase64 = val.startsWith('data:');
    let urlHost = '';
    try {
      if (/^https?:\/\//i.test(val)) urlHost = new URL(val).hostname.toLowerCase();
    } catch {
      urlHost = '';
    }
    const isSupabaseStorageUrl = val.includes('.supabase.co/storage/');
    const matchesConfiguredSupabase = Boolean(activeSupabaseHost && urlHost === activeSupabaseHost);
    const kind = isBase64
      ? 'base64'
      : (isSupabaseStorageUrl && (!activeSupabaseHost || matchesConfiguredSupabase)
          ? 'supabase_storage'
          : 'external_url');
    assets.push({
      ...asset,
      originalUrl: val,
      kind,
      supabaseProjectHost: isSupabaseStorageUrl ? urlHost : null,
      matchesConfiguredSupabase: isSupabaseStorageUrl ? (activeSupabaseHost ? matchesConfiguredSupabase : null) : null,
      assetKey: `${asset.source}:${asset.entityType}:${asset.entityId}:${asset.fieldPath}:${sha256Hex(Buffer.from(val, 'utf8')).slice(0, 12)}`
    });
  };

  // 1. Firebase products
  const fbProducts = Array.isArray(storedData.products)
    ? storedData.products.filter(Boolean)
    : Object.values(storedData.products || {}).filter(Boolean);

  for (const prod of fbProducts) {
    const pid = String(prod.id || 'unknown');
    const imgs = Array.isArray(prod.imgs) ? prod.imgs : (Array.isArray(prod.images) ? prod.images : []);
    imgs.forEach((u, idx) => {
      pushAsset({ source: 'firebase', entityType: 'product', entityId: pid, fieldPath: `imgs[${idx}]`, originalUrl: u });
    });
    const videos = Array.isArray(prod.videos) ? prod.videos : (Array.isArray(prod.videoUrls) ? prod.videoUrls : []);
    videos.forEach((u, idx) => {
      pushAsset({ source: 'firebase', entityType: 'product', entityId: pid, fieldPath: `videos[${idx}]`, originalUrl: u });
    });
    if (prod.video) {
      pushAsset({ source: 'firebase', entityType: 'product', entityId: pid, fieldPath: 'video', originalUrl: prod.video });
    }
  }

  // 2. Firebase categories
  const fbCategories = Array.isArray(storedData.categories)
    ? storedData.categories.filter(Boolean)
    : Object.values(storedData.categories || {}).filter(Boolean);
  for (const cat of fbCategories) {
    const cid = String(cat.id || 'unknown');
    if (cat.img || cat.image || cat.imageUrl) {
      pushAsset({
        source: 'firebase',
        entityType: 'category',
        entityId: cid,
        fieldPath: cat.img ? 'img' : (cat.image ? 'image' : 'imageUrl'),
        originalUrl: cat.img || cat.image || cat.imageUrl
      });
    }
  }

  // 3. Lookbook (images + videos + thumbnails), editorial, banners, concours, reviews
  const fbLookbook = Array.isArray(storedData.lookbook)
    ? storedData.lookbook.filter(Boolean)
    : Object.values(storedData.lookbook || {}).filter(Boolean);
  fbLookbook.forEach((entry, idx) => {
    const lid = String(entry.id || idx);
    for (const f of ['image', 'img', 'url', 'videoUrl', 'mediaUrl', 'thumbnailUrl']) {
      if (typeof entry[f] === 'string' && (/^https?:\/\//i.test(entry[f]) || entry[f].startsWith('data:'))) {
        pushAsset({
          source: 'firebase',
          entityType: 'lookbook',
          entityId: lid,
          fieldPath: f,
          originalUrl: entry[f]
        });
      }
    }
  });

  for (const nodeKey of ['editorial', 'accountConfig', 'concoursState', 'promoBanner', 'christmasTheme', 'ft_']) {
    const node = storedData[nodeKey];
    if (!node || typeof node !== 'object') continue;
    const walk = (val, p) => {
      if (typeof val === 'string' && (/^https?:\/\//i.test(val) || val.startsWith('data:'))) {
        pushAsset({ source: 'firebase', entityType: nodeKey, entityId: nodeKey, fieldPath: p, originalUrl: val });
      } else if (Array.isArray(val)) {
        val.forEach((v, i) => walk(v, `${p}[${i}]`));
      } else if (val && typeof val === 'object') {
        for (const [k, v] of Object.entries(val)) walk(v, p ? `${p}.${k}` : k);
      }
    };
    walk(node, '');
  }

  for (const revKey of ['reviews', 'pendingReviews']) {
    const revList = Array.isArray(storedData[revKey]) ? storedData[revKey] : Object.values(storedData[revKey] || {});
    revList.filter(Boolean).forEach((rev, idx) => {
      const rid = String(rev.id || idx);
      for (const f of ['imageUrl', 'photoUrl', 'image']) {
        if (typeof rev[f] === 'string' && (/^https?:\/\//i.test(rev[f]) || rev[f].startsWith('data:'))) {
          pushAsset({ source: 'firebase', entityType: revKey, entityId: rid, fieldPath: f, originalUrl: rev[f] });
        }
      }
    });
  }

  // 4. Supabase products & lookbook (canonical columns + legacy_data base64 mirrors if present)
  for (const row of Array.isArray(supabaseProducts) ? supabaseProducts : []) {
    const pid = String(row.id || 'unknown');
    const imgs = Array.isArray(row.images) ? row.images : [];
    imgs.forEach((u, idx) => {
      pushAsset({ source: 'supabase', entityType: 'product', entityId: pid, fieldPath: `images[${idx}]`, originalUrl: u });
    });
    const vids = Array.isArray(row.videos) ? row.videos : [];
    vids.forEach((u, idx) => {
      pushAsset({ source: 'supabase', entityType: 'product', entityId: pid, fieldPath: `videos[${idx}]`, originalUrl: u });
    });
    const legacyImgs = Array.isArray(row.legacy_data?.imgs) ? row.legacy_data.imgs : [];
    legacyImgs.forEach((u, idx) => {
      if (typeof u === 'string' && u.startsWith('data:') && !imgs.includes(u)) {
        pushAsset({ source: 'supabase', entityType: 'product', entityId: pid, fieldPath: `legacy_data.imgs[${idx}]`, originalUrl: u });
      }
    });
  }
  for (const row of Array.isArray(supabaseLookbook) ? supabaseLookbook : []) {
    const lid = String(row.id || 'unknown');
    for (const f of ['image_url', 'image', 'url', 'video_url', 'media_url', 'thumbnail_url']) {
      const u = row[f];
      if (typeof u === 'string' && (/^https?:\/\//i.test(u) || u.startsWith('data:'))) {
        pushAsset({ source: 'supabase', entityType: 'lookbook', entityId: lid, fieldPath: f, originalUrl: u });
      }
    }
  }

  return assets;
}

export async function verifyRemoteUrlAsset(url, { fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  if (isBlockedInternalUrl(url)) {
    return { valid: false, status: 0, reason: 'Blocked or invalid URL scheme/host' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      signal: controller.signal,
      headers: { Accept: 'image/*,video/*,*/*' }
    });
    if (!res.ok) {
      return { valid: false, status: res.status, reason: `HTTP ${res.status}` };
    }
    const contentType = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const arrayBuf = await res.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);
    if (!buffer.length) {
      return { valid: false, status: res.status, reason: 'Empty HTTP response body' };
    }
    return {
      valid: true,
      status: res.status,
      mime: contentType || 'application/octet-stream',
      ext: extForMime(contentType),
      byteSize: buffer.length,
      sha256: sha256Hex(buffer),
      buffer
    };
  } catch (err) {
    return { valid: false, status: 0, reason: err?.message || String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Safely migrates a single media asset (Base64 or external URL) to Supabase Storage,
 * then downloads/verifies the uploaded public URL and asserts exact SHA-256 hash
 * match BEFORE returning verified=true so original references are never lost.
 */
export async function migrateSingleAsset({
  asset,
  supaClient,
  bucket = 'product-media',
  fetchImpl = fetch,
  dryRun = false
}) {
  let decoded;
  if (asset.kind === 'base64') {
    decoded = decodeAndValidateBase64Asset(asset.originalUrl);
    if (!decoded.valid) {
      return { status: 'failed', verified: false, asset, reason: decoded.reason };
    }
  } else if (asset.kind === 'supabase_storage') {
    const check = await verifyRemoteUrlAsset(asset.originalUrl, { fetchImpl });
    return {
      status: check.valid ? 'verified' : 'failed',
      verified: check.valid,
      alreadyMigrated: check.valid,
      asset,
      migratedUrl: asset.originalUrl,
      sha256: check.sha256 || null,
      byteSize: check.byteSize || null,
      mimeType: check.mime || null,
      reason: check.valid ? null : check.reason
    };
  } else {
    decoded = await verifyRemoteUrlAsset(asset.originalUrl, { fetchImpl });
    if (!decoded.valid) {
      return { status: 'failed', verified: false, asset, reason: decoded.reason };
    }
  }

  const safeType = sanitizeSegment(asset.entityType, 'media');
  const safeId = sanitizeSegment(asset.entityId, 'item');
  const shortHash = decoded.sha256.slice(0, 16);
  const objectPath = `${safeType}/${safeId}/${shortHash}.${decoded.ext}`;

  if (dryRun || !supaClient) {
    return {
      status: 'dry_run_ready',
      verified: false,
      dryRun: true,
      asset,
      proposedBucket: bucket,
      proposedPath: objectPath,
      mimeType: decoded.mime,
      byteSize: decoded.byteSize,
      sha256: decoded.sha256
    };
  }

  const { error: uploadError } = await supaClient.storage
    .from(bucket)
    .upload(objectPath, decoded.buffer, {
      contentType: decoded.mime,
      cacheControl: '31536000',
      upsert: false
    });

  const isAlreadyExists = Boolean(
    uploadError &&
    (String(uploadError.statusCode || '') === '409' ||
      uploadError.status === 409 ||
      /already exists|duplicate/i.test(String(uploadError.message || '')))
  );

  if (uploadError && !isAlreadyExists) {
    return {
      status: 'failed',
      verified: false,
      asset,
      reason: uploadError.message || 'Supabase upload failed'
    };
  }

  const { data: pubData } = supaClient.storage.from(bucket).getPublicUrl(objectPath);
  const publicUrl = String(pubData?.publicUrl || '').trim();
  if (!publicUrl) {
    return { status: 'failed', verified: false, asset, reason: 'Public URL not returned' };
  }

  // CRITICAL: Verify uploaded destination returns HTTP 200 and exact SHA-256 hash match BEFORE permitting reference replacement
  const verifiedRemote = await verifyRemoteUrlAsset(publicUrl, { fetchImpl });
  if (!verifiedRemote.valid) {
    return {
      status: 'failed',
      verified: false,
      asset,
      migratedUrl: publicUrl,
      reason: `Destination verification failed: ${verifiedRemote.reason}`
    };
  }
  if (verifiedRemote.sha256 !== decoded.sha256) {
    return {
      status: 'failed',
      verified: false,
      asset,
      migratedUrl: publicUrl,
      reason: `SHA-256 mismatch (source=${decoded.sha256}, dest=${verifiedRemote.sha256})`
    };
  }

  return {
    status: 'verified',
    verified: true,
    deduplicated: isAlreadyExists,
    asset,
    migratedUrl: publicUrl,
    storageBucket: bucket,
    storagePath: objectPath,
    mimeType: decoded.mime,
    byteSize: decoded.byteSize,
    sha256: decoded.sha256,
    verifiedAt: new Date().toISOString()
  };
}
