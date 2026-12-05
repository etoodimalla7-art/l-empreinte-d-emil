const CHRISTMAS_DRAFT_STORE_KEY = 'christmasThemeDraft';
const CHRISTMAS_PUBLISHED_STORE_KEY = 'christmasThemePublished';

const ALLOWED_TIMEZONES = new Set([
  'Africa/Douala',
  'UTC',
  'Europe/Paris',
  'Europe/London',
  'America/New_York',
  'America/Montreal'
]);

const DEFAULT_CHRISTMAS_THEME = Object.freeze({
  version: 1,
  publishedVersion: 1,
  enabled: false,
  animationsEnabled: true,
  highlightTopProducts: true,
  updatedAt: null,
  publishedAt: null,
  updatedBy: 'system',
  elements: Object.freeze({
    headerDecor: true,
    footerDecor: true,
    garlands: true,
    goldStars: true,
    particles: true,
    snowflakes: true,
    pineBranches: true,
    heroBanner: true,
    productBadges: true,
    promoDecor: true,
    concoursDecor: true
  }),
  style: Object.freeze({
    accentColor: '#C9A84C',
    lightGoldColor: '#E8C97A',
    glowColor: '#D4AF37',
    badgeBgColor: '#14110B',
    badgeTextColor: '#E8C97A',
    pineTintColor: '#1E3326',
    crimsonAccentColor: '#6B1D26',
    intensity: 'luxe'
  }),
  schedule: Object.freeze({
    autoActivate: false,
    autoDeactivate: false,
    startAt: '',
    endAt: '',
    timezone: 'Africa/Douala'
  }),
  heroBanner: Object.freeze({
    visible: true,
    imageUrl: '/assets/christmas/hero-noel.jpg',
    cardImageUrl: '/assets/christmas/coffret-noel.jpg',
    overlayOpacity: 0.62,
    fr: Object.freeze({
      kicker: "ÉDITION DES FÊTES · NOËL D'OR",
      title: "L'Art d'Offrir l'Exception",
      subtitle:
        "Coffrets de parfumerie rare, pièces iconiques et rubans dorés pour sublimer vos célébrations de fin d'année.",
      badge: 'SÉLECTION FESTIVE',
      ctaLabel: 'Découvrir les idées cadeaux',
      secondaryCtaLabel: 'Jeu Concours des Fêtes',
      footnote: 'Écrin signature noir & or offert sur nos sélections festives.'
    }),
    en: Object.freeze({
      kicker: 'HOLIDAY EDITION · GOLDEN NOËL',
      title: 'The Art of Gifted Luxury',
      subtitle:
        'Rare fragrance coffrets, signature pieces and satin gold ribbons curated for your year-end celebrations.',
      badge: 'FESTIVE SELECTION',
      ctaLabel: 'Explore Gift Selection',
      secondaryCtaLabel: 'Holiday Contest',
      footnote: 'Signature black & gold presentation on our festive editions.'
    })
  }),
  headerDecor: Object.freeze({
    frLabel: 'Édition Noël',
    enLabel: 'Holiday Edition'
  }),
  footerDecor: Object.freeze({
    frNote: "Édition Spéciale Fêtes de Fin d'Année · L'Empreinte D'Emil",
    enNote: "Special Holiday Season Edition · L'Empreinte D'Emil"
  }),
  promoBannerDecor: Object.freeze({
    frTag: 'PRIVILÈGE DES FÊTES',
    enTag: 'HOLIDAY PRIVILEGE',
    frNote: "Sublimez vos cadeaux de fin d'année.",
    enNote: 'Elevate your year-end gifting.'
  }),
  concoursDecor: Object.freeze({
    frBadge: 'SPÉCIAL FÊTES',
    enBadge: 'HOLIDAY SPECIAL',
    frNote: 'Édition festive du Jeu Concours · Tentez votre chance.',
    enNote: 'Festive Holiday Contest Edition · Try your luck.'
  }),
  badges: Object.freeze({
    christmas_selection: Object.freeze({
      fr: 'Sélection de Noël',
      en: 'Christmas Selection',
      icon: '✦'
    }),
    gift_idea: Object.freeze({
      fr: 'Idée cadeau',
      en: 'Gift Idea',
      icon: '🎁'
    }),
    ideal_gift: Object.freeze({
      fr: 'Cadeau idéal',
      en: 'Ideal Gift',
      icon: '✧'
    }),
    holiday_edition: Object.freeze({
      fr: 'Édition des fêtes',
      en: 'Holiday Edition',
      icon: '★'
    })
  }),
  productAssignments: Object.freeze({})
});

function sanitizeCleanText(value, maxLength = 160, fallback = '') {
  if (value === undefined || value === null) return fallback;
  const cleaned = String(value)
    .replace(/[\u0000-\u001F\u007F<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, maxLength);
}

function sanitizeHexColor(value, fallback) {
  const raw = String(value || '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(raw)) return raw.toUpperCase();
  if (/^#[0-9a-fA-F]{3}$/.test(raw)) {
    return (
      '#' +
      raw
        .slice(1)
        .split('')
        .map((c) => c + c)
        .join('')
        .toUpperCase()
    );
  }
  return fallback;
}

function sanitizeImageUrl(value, fallback = '') {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (raw.length > 2048 && !raw.startsWith('data:image/')) {
    throw new Error('URL image trop longue.');
  }
  if (/^\/assets\/[a-zA-Z0-9/_\-.]+$/.test(raw) && !raw.includes('..')) {
    return raw;
  }
  if (/^https:\/\//i.test(raw)) {
    return raw;
  }
  if (/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(raw)) {
    return raw;
  }
  if (/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=_-]+$/i.test(raw) && raw.length <= 250_000) {
    return raw;
  }
  throw new Error(
    `URL d'image invalide (${raw.slice(0, 48)}). Utilisez une URL HTTPS ou l'outil Upload.`
  );
}

function isValidTimeZone(tz) {
  if (!tz || typeof tz !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function normalizeTimeZone(tz, fallback = 'Africa/Douala') {
  const raw = String(tz || '').trim();
  if (ALLOWED_TIMEZONES.has(raw) || isValidTimeZone(raw)) {
    return raw;
  }
  return fallback;
}

function normalizeScheduleDateString(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(raw)) {
    return raw.slice(0, 16);
  }
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Date de planification invalide : ${raw.slice(0, 40)}`);
  }
  return raw;
}

function parseDateInTimeZone(value, timeZone = 'Africa/Douala') {
  const raw = String(value || '').trim();
  if (!raw) return null;

  // Explicit offset / Z -> direct ISO parse
  if (/(Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }

  // Naive YYYY-MM-DDTHH:mm(:ss) interpreted in store timeZone
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) {
    const fallbackMs = Date.parse(raw);
    return Number.isFinite(fallbackMs) ? fallbackMs : null;
  }

  const [, yr, mo, da, hr, mi, se = '00'] = m;
  const tz = normalizeTimeZone(timeZone);
  const utcGuess = Date.UTC(Number(yr), Number(mo) - 1, Number(da), Number(hr), Number(mi), Number(se));

  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    });
    const parts = Object.fromEntries(fmt.formatToParts(new Date(utcGuess)).map((p) => [p.type, p.value]));
    const asUtc = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour === '24' ? '00' : parts.hour),
      Number(parts.minute),
      Number(parts.second)
    );
    const offsetMs = asUtc - utcGuess;
    return utcGuess - offsetMs;
  } catch {
    return utcGuess;
  }
}

function normalizeHeroLocale(rawLocale, defaultLocale, prevLocale = {}) {
  const src = rawLocale && typeof rawLocale === 'object' ? rawLocale : {};
  const base = { ...defaultLocale, ...(prevLocale && typeof prevLocale === 'object' ? prevLocale : {}) };
  const pick = (field, maxLen) =>
    Object.prototype.hasOwnProperty.call(src, field)
      ? sanitizeCleanText(src[field], maxLen, '')
      : base[field];

  return {
    kicker: pick('kicker', 90),
    title: pick('title', 140),
    subtitle: pick('subtitle', 320),
    badge: pick('badge', 60),
    ctaLabel: pick('ctaLabel', 80),
    secondaryCtaLabel: pick('secondaryCtaLabel', 80),
    footnote: pick('footnote', 220)
  };
}

function normalizeBadgesDictionary(rawBadges, prevBadges = {}) {
  const src = rawBadges && typeof rawBadges === 'object' && !Array.isArray(rawBadges) ? rawBadges : {};
  const out = {};
  for (const key of Object.keys(DEFAULT_CHRISTMAS_THEME.badges)) {
    const def = DEFAULT_CHRISTMAS_THEME.badges[key];
    const prev = prevBadges?.[key] || {};
    const cur = src[key] && typeof src[key] === 'object' ? src[key] : {};
    out[key] = {
      fr: Object.prototype.hasOwnProperty.call(cur, 'fr')
        ? sanitizeCleanText(cur.fr, 48, def.fr) || def.fr
        : sanitizeCleanText(prev.fr, 48, def.fr) || def.fr,
      en: Object.prototype.hasOwnProperty.call(cur, 'en')
        ? sanitizeCleanText(cur.en, 48, def.en) || def.en
        : sanitizeCleanText(prev.en, 48, def.en) || def.en,
      icon: Object.prototype.hasOwnProperty.call(cur, 'icon')
        ? sanitizeCleanText(cur.icon, 6, def.icon)
        : sanitizeCleanText(prev.icon, 6, def.icon)
    };
  }
  return out;
}

function normalizeProductAssignments(rawAssignments) {
  if (!rawAssignments || typeof rawAssignments !== 'object' || Array.isArray(rawAssignments)) {
    return {};
  }
  const allowedBadgeKeys = new Set(Object.keys(DEFAULT_CHRISTMAS_THEME.badges));
  const out = {};
  let count = 0;
  for (const [rawId, val] of Object.entries(rawAssignments)) {
    if (count >= 400) break;
    const productId = sanitizeCleanText(rawId, 120, '');
    if (!productId || !val) continue;
    if (typeof val === 'string') {
      const badgeKey = allowedBadgeKeys.has(val) ? val : 'christmas_selection';
      out[productId] = { badgeKey, customFR: '', customEN: '' };
      count++;
    } else if (typeof val === 'object') {
      const badgeKey = sanitizeCleanText(val.badgeKey, 40, '');
      if (!badgeKey || badgeKey === 'none') continue;
      out[productId] = {
        badgeKey: allowedBadgeKeys.has(badgeKey) ? badgeKey : 'christmas_selection',
        customFR: sanitizeCleanText(val.customFR, 48, ''),
        customEN: sanitizeCleanText(val.customEN, 48, '')
      };
      count++;
    }
  }
  return out;
}

function normalizeChristmasTheme(raw, previous = null) {
  const base = previous && typeof previous === 'object' ? previous : DEFAULT_CHRISTMAS_THEME;
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  const prevElements = base.elements || DEFAULT_CHRISTMAS_THEME.elements;
  const srcElements = src.elements && typeof src.elements === 'object' ? src.elements : {};
  const elements = {};
  for (const key of Object.keys(DEFAULT_CHRISTMAS_THEME.elements)) {
    elements[key] =
      srcElements[key] !== undefined ? Boolean(srcElements[key]) : Boolean(prevElements[key]);
  }

  const prevStyle = base.style || DEFAULT_CHRISTMAS_THEME.style;
  const srcStyle = src.style && typeof src.style === 'object' ? src.style : {};
  const rawIntensity = String(srcStyle.intensity || prevStyle.intensity || 'luxe');
  const style = {
    accentColor: sanitizeHexColor(srcStyle.accentColor ?? prevStyle.accentColor, DEFAULT_CHRISTMAS_THEME.style.accentColor),
    lightGoldColor: sanitizeHexColor(srcStyle.lightGoldColor ?? prevStyle.lightGoldColor, DEFAULT_CHRISTMAS_THEME.style.lightGoldColor),
    glowColor: sanitizeHexColor(srcStyle.glowColor ?? prevStyle.glowColor, DEFAULT_CHRISTMAS_THEME.style.glowColor),
    badgeBgColor: sanitizeHexColor(srcStyle.badgeBgColor ?? prevStyle.badgeBgColor, DEFAULT_CHRISTMAS_THEME.style.badgeBgColor),
    badgeTextColor: sanitizeHexColor(srcStyle.badgeTextColor ?? prevStyle.badgeTextColor, DEFAULT_CHRISTMAS_THEME.style.badgeTextColor),
    pineTintColor: sanitizeHexColor(srcStyle.pineTintColor ?? prevStyle.pineTintColor, DEFAULT_CHRISTMAS_THEME.style.pineTintColor),
    crimsonAccentColor: sanitizeHexColor(srcStyle.crimsonAccentColor ?? prevStyle.crimsonAccentColor, DEFAULT_CHRISTMAS_THEME.style.crimsonAccentColor),
    intensity: ['subtle', 'luxe', 'festive'].includes(rawIntensity) ? rawIntensity : 'luxe'
  };

  const prevSchedule = base.schedule || DEFAULT_CHRISTMAS_THEME.schedule;
  const srcSchedule = src.schedule && typeof src.schedule === 'object' ? src.schedule : {};
  const timezone = normalizeTimeZone(
    srcSchedule.timezone !== undefined ? srcSchedule.timezone : prevSchedule.timezone,
    DEFAULT_CHRISTMAS_THEME.schedule.timezone
  );
  const startAt =
    srcSchedule.startAt !== undefined
      ? normalizeScheduleDateString(srcSchedule.startAt)
      : String(prevSchedule.startAt || '');
  const endAt =
    srcSchedule.endAt !== undefined
      ? normalizeScheduleDateString(srcSchedule.endAt)
      : String(prevSchedule.endAt || '');

  const schedule = {
    autoActivate:
      srcSchedule.autoActivate !== undefined
        ? Boolean(srcSchedule.autoActivate)
        : Boolean(prevSchedule.autoActivate),
    autoDeactivate:
      srcSchedule.autoDeactivate !== undefined
        ? Boolean(srcSchedule.autoDeactivate)
        : Boolean(prevSchedule.autoDeactivate),
    startAt,
    endAt,
    timezone
  };

  if (schedule.startAt && schedule.endAt) {
    const startMs = parseDateInTimeZone(schedule.startAt, schedule.timezone);
    const endMs = parseDateInTimeZone(schedule.endAt, schedule.timezone);
    if (startMs !== null && endMs !== null && endMs <= startMs) {
      throw new Error('La date de fin planifiée doit être postérieure à la date de début.');
    }
  }

  const prevHero = base.heroBanner || DEFAULT_CHRISTMAS_THEME.heroBanner;
  const srcHero = src.heroBanner && typeof src.heroBanner === 'object' ? src.heroBanner : {};
  const rawOpacity =
    srcHero.overlayOpacity !== undefined ? Number(srcHero.overlayOpacity) : Number(prevHero.overlayOpacity ?? 0.62);
  const overlayOpacity = Number.isFinite(rawOpacity)
    ? Math.max(0.2, Math.min(0.92, Math.round(rawOpacity * 100) / 100))
    : 0.62;

  const heroBanner = {
    visible: srcHero.visible !== undefined ? Boolean(srcHero.visible) : prevHero.visible !== false,
    imageUrl:
      srcHero.imageUrl !== undefined
        ? sanitizeImageUrl(srcHero.imageUrl, DEFAULT_CHRISTMAS_THEME.heroBanner.imageUrl)
        : sanitizeImageUrl(prevHero.imageUrl, DEFAULT_CHRISTMAS_THEME.heroBanner.imageUrl),
    cardImageUrl:
      srcHero.cardImageUrl !== undefined
        ? sanitizeImageUrl(srcHero.cardImageUrl, DEFAULT_CHRISTMAS_THEME.heroBanner.cardImageUrl)
        : sanitizeImageUrl(prevHero.cardImageUrl, DEFAULT_CHRISTMAS_THEME.heroBanner.cardImageUrl),
    overlayOpacity,
    fr: normalizeHeroLocale(srcHero.fr, DEFAULT_CHRISTMAS_THEME.heroBanner.fr, prevHero.fr),
    en: normalizeHeroLocale(srcHero.en, DEFAULT_CHRISTMAS_THEME.heroBanner.en, prevHero.en)
  };

  const prevHeader = base.headerDecor || DEFAULT_CHRISTMAS_THEME.headerDecor;
  const srcHeader = src.headerDecor && typeof src.headerDecor === 'object' ? src.headerDecor : {};
  const headerDecor = {
    frLabel:
      srcHeader.frLabel !== undefined
        ? sanitizeCleanText(srcHeader.frLabel, 48, '')
        : String(prevHeader.frLabel || DEFAULT_CHRISTMAS_THEME.headerDecor.frLabel),
    enLabel:
      srcHeader.enLabel !== undefined
        ? sanitizeCleanText(srcHeader.enLabel, 48, '')
        : String(prevHeader.enLabel || DEFAULT_CHRISTMAS_THEME.headerDecor.enLabel)
  };

  const prevFooter = base.footerDecor || DEFAULT_CHRISTMAS_THEME.footerDecor;
  const srcFooter = src.footerDecor && typeof src.footerDecor === 'object' ? src.footerDecor : {};
  const footerDecor = {
    frNote:
      srcFooter.frNote !== undefined
        ? sanitizeCleanText(srcFooter.frNote, 140, '')
        : String(prevFooter.frNote || DEFAULT_CHRISTMAS_THEME.footerDecor.frNote),
    enNote:
      srcFooter.enNote !== undefined
        ? sanitizeCleanText(srcFooter.enNote, 140, '')
        : String(prevFooter.enNote || DEFAULT_CHRISTMAS_THEME.footerDecor.enNote)
  };

  const prevPromo = base.promoBannerDecor || DEFAULT_CHRISTMAS_THEME.promoBannerDecor;
  const srcPromo = src.promoBannerDecor && typeof src.promoBannerDecor === 'object' ? src.promoBannerDecor : {};
  const promoBannerDecor = {
    frTag:
      srcPromo.frTag !== undefined
        ? sanitizeCleanText(srcPromo.frTag, 60, '')
        : String(prevPromo.frTag || DEFAULT_CHRISTMAS_THEME.promoBannerDecor.frTag),
    enTag:
      srcPromo.enTag !== undefined
        ? sanitizeCleanText(srcPromo.enTag, 60, '')
        : String(prevPromo.enTag || DEFAULT_CHRISTMAS_THEME.promoBannerDecor.enTag),
    frNote:
      srcPromo.frNote !== undefined
        ? sanitizeCleanText(srcPromo.frNote, 140, '')
        : String(prevPromo.frNote || DEFAULT_CHRISTMAS_THEME.promoBannerDecor.frNote),
    enNote:
      srcPromo.enNote !== undefined
        ? sanitizeCleanText(srcPromo.enNote, 140, '')
        : String(prevPromo.enNote || DEFAULT_CHRISTMAS_THEME.promoBannerDecor.enNote)
  };

  const prevConcours = base.concoursDecor || DEFAULT_CHRISTMAS_THEME.concoursDecor;
  const srcConcours = src.concoursDecor && typeof src.concoursDecor === 'object' ? src.concoursDecor : {};
  const concoursDecor = {
    frBadge:
      srcConcours.frBadge !== undefined
        ? sanitizeCleanText(srcConcours.frBadge, 60, '')
        : String(prevConcours.frBadge || DEFAULT_CHRISTMAS_THEME.concoursDecor.frBadge),
    enBadge:
      srcConcours.enBadge !== undefined
        ? sanitizeCleanText(srcConcours.enBadge, 60, '')
        : String(prevConcours.enBadge || DEFAULT_CHRISTMAS_THEME.concoursDecor.enBadge),
    frNote:
      srcConcours.frNote !== undefined
        ? sanitizeCleanText(srcConcours.frNote, 140, '')
        : String(prevConcours.frNote || DEFAULT_CHRISTMAS_THEME.concoursDecor.frNote),
    enNote:
      srcConcours.enNote !== undefined
        ? sanitizeCleanText(srcConcours.enNote, 140, '')
        : String(prevConcours.enNote || DEFAULT_CHRISTMAS_THEME.concoursDecor.enNote)
  };

  const badges = normalizeBadgesDictionary(src.badges, base.badges);
  const productAssignments =
    src.productAssignments !== undefined
      ? normalizeProductAssignments(src.productAssignments)
      : normalizeProductAssignments(base.productAssignments);

  const versionNum = Math.max(1, Math.trunc(Number(src.version ?? base.version ?? 1) || 1));
  const publishedVersionNum = Math.max(
    0,
    Math.trunc(Number(src.publishedVersion ?? base.publishedVersion ?? 1) || 0)
  );

  return {
    version: versionNum,
    publishedVersion: publishedVersionNum,
    enabled: src.enabled !== undefined ? Boolean(src.enabled) : Boolean(base.enabled),
    animationsEnabled:
      src.animationsEnabled !== undefined
        ? Boolean(src.animationsEnabled)
        : Boolean(base.animationsEnabled),
    highlightTopProducts:
      src.highlightTopProducts !== undefined
        ? Boolean(src.highlightTopProducts)
        : base.highlightTopProducts !== false,
    updatedAt: typeof src.updatedAt === 'string' && src.updatedAt.trim() ? src.updatedAt.trim() : base.updatedAt || null,
    publishedAt: typeof src.publishedAt === 'string' && src.publishedAt.trim() ? src.publishedAt.trim() : base.publishedAt || null,
    updatedBy: typeof src.updatedBy === 'string' && src.updatedBy.trim() ? src.updatedBy.trim() : base.updatedBy || 'system',
    elements,
    style,
    schedule,
    heroBanner,
    headerDecor,
    footerDecor,
    promoBannerDecor,
    concoursDecor,
    badges,
    productAssignments
  };
}

function computeChristmasEffectiveState(publishedConfig, nowMs = Date.now()) {
  const cfg = normalizeChristmasTheme(publishedConfig, DEFAULT_CHRISTMAS_THEME);
  const sch = cfg.schedule || {};
  const startMs = parseDateInTimeZone(sch.startAt, sch.timezone);
  const endMs = parseDateInTimeZone(sch.endAt, sch.timezone);

  let isActiveNow = Boolean(cfg.enabled);
  let scheduleStatus = isActiveNow ? 'active' : 'disabled';
  let nextTransitionAt = null;

  if (sch.autoDeactivate && endMs !== null && nowMs >= endMs) {
    isActiveNow = false;
    scheduleStatus = 'expired';
  } else if (sch.autoActivate && startMs !== null) {
    if (nowMs < startMs) {
      isActiveNow = false;
      scheduleStatus = 'scheduled';
      nextTransitionAt = new Date(startMs).toISOString();
    } else {
      isActiveNow = true;
      scheduleStatus = 'scheduled_active';
      if (sch.autoDeactivate && endMs !== null && endMs > nowMs) {
        nextTransitionAt = new Date(endMs).toISOString();
      }
    }
  } else if (isActiveNow && sch.autoDeactivate && endMs !== null && endMs > nowMs) {
    nextTransitionAt = new Date(endMs).toISOString();
  }

  return {
    theme: cfg,
    isActiveNow,
    scheduleStatus,
    startAtMs: startMs,
    endAtMs: endMs,
    nextTransitionAt,
    serverNow: new Date(nowMs).toISOString()
  };
}

function stripMetaForDiff(theme) {
  const clean = normalizeChristmasTheme(theme, DEFAULT_CHRISTMAS_THEME);
  const { version: _v, publishedVersion: _pv, updatedAt: _u, publishedAt: _p, updatedBy: _ub, ...content } = clean;
  return content;
}

function hasUnpublishedChristmasChanges(draft, published) {
  return JSON.stringify(stripMetaForDiff(draft)) !== JSON.stringify(stripMetaForDiff(published));
}

export {
  CHRISTMAS_DRAFT_STORE_KEY,
  CHRISTMAS_PUBLISHED_STORE_KEY,
  ALLOWED_TIMEZONES,
  DEFAULT_CHRISTMAS_THEME,
  normalizeChristmasTheme,
  computeChristmasEffectiveState,
  hasUnpublishedChristmasChanges,
  parseDateInTimeZone
};
