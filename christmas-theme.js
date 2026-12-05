(function () {
  'use strict';

  const BADGE_KEYS = [
    'christmas_selection',
    'gift_idea',
    'ideal_gift',
    'holiday_edition'
  ];

  const ELEMENT_META = [
    { key: 'garlands', label: 'Guirlandes lumineuses dorées' },
    { key: 'goldStars', label: 'Étoiles dorées' },
    { key: 'particles', label: 'Particules lumineuses' },
    { key: 'snowflakes', label: 'Flocons subtils' },
    { key: 'pineBranches', label: 'Branches de sapin' },
    { key: 'headerDecor', label: 'Décoration Header' },
    { key: 'footerDecor', label: 'Décoration Footer' },
    { key: 'productBadges', label: 'Badges festifs produits' },
    { key: 'heroBanner', label: 'Bannière & visuel Hero Noël' },
    { key: 'promoDecor', label: 'Décoration Promotions' },
    { key: 'concoursDecor', label: 'Décoration Jeu Concours' }
  ];

  const DEFAULT_CLIENT_THEME = {
    version: 1,
    publishedVersion: 1,
    enabled: false,
    animationsEnabled: true,
    highlightTopProducts: true,
    elements: {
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
    },
    style: {
      accentColor: '#C9A84C',
      lightGoldColor: '#E8C97A',
      glowColor: '#D4AF37',
      badgeBgColor: '#14110B',
      badgeTextColor: '#E8C97A',
      pineTintColor: '#1E3326',
      crimsonAccentColor: '#6B1D26',
      intensity: 'luxe'
    },
    schedule: {
      autoActivate: false,
      autoDeactivate: false,
      startAt: '',
      endAt: '',
      timezone: 'Africa/Douala'
    },
    heroBanner: {
      visible: true,
      imageUrl: '/assets/christmas/hero-noel.jpg',
      cardImageUrl: '/assets/christmas/coffret-noel.jpg',
      overlayOpacity: 0.62,
      fr: {
        kicker: "ÉDITION DES FÊTES · NOËL D'OR",
        title: "L'Art d'Offrir l'Exception",
        subtitle: "Coffrets de parfumerie rare, pièces iconiques et rubans dorés pour sublimer vos célébrations de fin d'année.",
        badge: 'SÉLECTION FESTIVE',
        ctaLabel: 'Découvrir les idées cadeaux',
        secondaryCtaLabel: 'Jeu Concours des Fêtes',
        footnote: 'Écrin signature noir & or offert sur nos sélections festives.'
      },
      en: {
        kicker: 'HOLIDAY EDITION · GOLDEN NOËL',
        title: 'The Art of Gifted Luxury',
        subtitle: 'Rare fragrance coffrets, signature pieces and satin gold ribbons curated for your year-end celebrations.',
        badge: 'FESTIVE SELECTION',
        ctaLabel: 'Explore Gift Selection',
        secondaryCtaLabel: 'Holiday Contest',
        footnote: 'Signature black & gold presentation on our festive editions.'
      }
    },
    headerDecor: { frLabel: 'Édition Noël', enLabel: 'Holiday Edition' },
    footerDecor: {
      frNote: "Édition Spéciale Fêtes de Fin d'Année · L'Empreinte D'Emil",
      enNote: "Special Holiday Season Edition · L'Empreinte D'Emil"
    },
    promoBannerDecor: {
      frTag: 'PRIVILÈGE DES FÊTES',
      enTag: 'HOLIDAY PRIVILEGE',
      frNote: "Sublimez vos cadeaux de fin d'année.",
      enNote: 'Elevate your year-end gifting.'
    },
    concoursDecor: {
      frBadge: 'SPÉCIAL FÊTES',
      enBadge: 'HOLIDAY SPECIAL',
      frNote: 'Édition festive du Jeu Concours · Tentez votre chance.',
      enNote: 'Festive Holiday Contest Edition · Try your luck.'
    },
    badges: {
      christmas_selection: { fr: 'Sélection de Noël', en: 'Christmas Selection', icon: '✦' },
      gift_idea: { fr: 'Idée cadeau', en: 'Gift Idea', icon: '◈' },
      ideal_gift: { fr: 'Cadeau idéal', en: 'Ideal Gift', icon: '✧' },
      holiday_edition: { fr: 'Édition des fêtes', en: 'Holiday Edition', icon: '★' }
    },
    productAssignments: {}
  };

  const _host = typeof location !== 'undefined' ? String(location.hostname || '') : '';
  const FALLBACK_API_BASE = (/^(localhost|127\.0\.0\.1)$/i.test(_host) || !_host || _host.endsWith('.run.app') || _host.includes('l-empreinte-d-emil-1'))
    ? ''
    : 'https://l-empreinte-d-emil-1.onrender.com';

  function apiUrl(path) {
    if (typeof window.emilApiUrl === 'function') return window.emilApiUrl(path);
    const p = String(path || '').startsWith('/') ? String(path || '') : '/' + String(path || '');
    return (FALLBACK_API_BASE || '') + p;
  }

  function escHtml(v) {
    return String(v ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    }[c]));
  }

  function readCurrentLang() {
    try {
      if (typeof window.lang === 'string') {
        const wl = window.lang.trim().toLowerCase();
        if (wl === 'en' || wl === 'fr') return wl;
      }
      if (typeof lang === 'string') {
        const ll = lang.trim().toLowerCase();
        if (ll === 'en' || ll === 'fr') return ll;
      }
      const raw = localStorage.getItem('lemil_lang');
      const cleaned = String(raw || '').trim().replace(/^"+|"+$/g, '').toLowerCase();
      if (cleaned === 'en') return 'en';
    } catch (_) {}
    return 'fr';
  }

  function parseDateInTz(value, timeZone) {
    const raw = String(value || '').trim();
    if (!raw) return null;
    if (/(Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
      const ms = Date.parse(raw);
      return Number.isFinite(ms) ? ms : null;
    }
    const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/);
    if (!m) {
      const fb = Date.parse(raw);
      return Number.isFinite(fb) ? fb : null;
    }
    const [, yr, mo, da, hr, mi, se = '00'] = m;
    const utcGuess = Date.UTC(Number(yr), Number(mo) - 1, Number(da), Number(hr), Number(mi), Number(se));
    try {
      const fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: timeZone || 'Africa/Douala',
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
      return utcGuess - (asUtc - utcGuess);
    } catch (_) {
      return utcGuess;
    }
  }

  function evaluateClientSchedule(theme, nowMs = Date.now()) {
    const sch = theme?.schedule || {};
    const startMs = parseDateInTz(sch.startAt, sch.timezone);
    const endMs = parseDateInTz(sch.endAt, sch.timezone);
    let active = Boolean(theme?.enabled);
    let status = active ? 'active' : 'disabled';

    if (sch.autoDeactivate && endMs !== null && nowMs >= endMs) {
      active = false;
      status = 'expired';
    } else if (sch.autoActivate && startMs !== null) {
      if (nowMs < startMs) {
        active = false;
        status = 'scheduled';
      } else {
        active = true;
        status = 'scheduled_active';
      }
    }
    return { isActiveNow: active, scheduleStatus: status };
  }

  const runtimeState = {
    theme: DEFAULT_CLIENT_THEME,
    isActiveNow: false,
    scheduleStatus: 'disabled',
    isPreviewMode: false,
    previewLangOverride: null
  };
  window.__emilChristmasState = runtimeState;

  function activeLang() {
    if (runtimeState.isPreviewMode && (runtimeState.previewLangOverride === 'fr' || runtimeState.previewLangOverride === 'en')) {
      return runtimeState.previewLangOverride;
    }
    return readCurrentLang();
  }

  function isElementEnabled(key) {
    if (!runtimeState.isActiveNow) return false;
    return runtimeState.theme?.elements?.[key] !== false;
  }

  function ensureBaseChristmasStyles() {
    if (typeof document === 'undefined' || !document.head) return;
    if (document.getElementById('emil-christmas-styles') || document.getElementById('emil-christmas-base-styles')) return;
    const st = document.createElement('style');
    st.id = 'emil-christmas-base-styles';
    st.textContent = `
      :root{--xmas-accent:#C9A84C;--xmas-gold-light:#E8C97A;--xmas-glow:#D4AF37;--xmas-badge-bg:#14110B;--xmas-badge-text:#E8C97A;--xmas-pine:#1E3326;}
      #xmas-ambient-layer{position:fixed;inset:0;pointer-events:none;z-index:950;overflow:hidden}
      .xmas-amb-star{position:fixed;display:flex;align-items:center;justify-content:center;color:var(--xmas-gold-light);font-size:11px;line-height:1;opacity:.35;text-shadow:0 0 10px rgba(212,175,55,.45);animation:xmasStarTwinkle 4.5s ease-in-out infinite;will-change:transform,opacity}
      .xmas-amb-particle{position:fixed;border-radius:50%;background:radial-gradient(circle,var(--xmas-gold-light) 0%,var(--xmas-accent) 55%,transparent 75%);opacity:.35;animation:xmasFloatGlow 8s ease-in-out infinite;will-change:transform,opacity}
      .xmas-amb-snow{position:fixed;top:-16px;border-radius:50%;background:radial-gradient(circle,rgba(245,240,232,.78) 0%,rgba(232,201,122,.28) 70%,transparent 100%);opacity:.42;animation:xmasSnowDrift 12s linear infinite;will-change:transform,opacity}
      @keyframes xmasStarTwinkle{0%,100%{opacity:.18;transform:scale(.85) rotate(0deg)}50%{opacity:.78;transform:scale(1.18) rotate(12deg)}}
      @keyframes xmasFloatGlow{0%,100%{opacity:.16;transform:translate3d(0,0,0) scale(.9)}50%{opacity:.55;transform:translate3d(6px,-18px,0) scale(1.15)}}
      @keyframes xmasSnowDrift{0%{transform:translate3d(0,-10px,0);opacity:0}12%{opacity:.45}88%{opacity:.35}100%{transform:translate3d(18px,102vh,0);opacity:0}}
      @keyframes xmasBulbPulse{0%,100%{opacity:.42}50%{opacity:1}}
      body.emil-xmas-no-anim .xmas-amb-star,body.emil-xmas-no-anim .xmas-amb-particle,body.emil-xmas-no-anim .xmas-amb-snow,body.emil-xmas-no-anim .xmas-bulb{animation:none!important}
      body.emil-xmas-no-anim .xmas-amb-snow{display:none!important}
      @media(prefers-reduced-motion:reduce){.xmas-amb-star,.xmas-amb-particle,.xmas-amb-snow,.xmas-bulb{animation:none!important}.xmas-amb-snow{display:none!important}}
      #xmas-nav-garland{position:absolute;top:0;left:0;right:0;height:14px;pointer-events:none;overflow:hidden;z-index:2}
      #xmas-nav-garland svg{width:100%;height:14px;display:block}
      .xmas-bulb{animation:xmasBulbPulse 3.4s ease-in-out infinite}.xmas-bulb-b{animation-delay:1.7s}
      .xmas-header-chip{display:inline-flex;align-items:center;gap:5px;padding:3px 9px;margin-left:8px;flex-shrink:0;font-size:9.5px;font-weight:600;letter-spacing:.14em;text-transform:uppercase;white-space:nowrap;color:var(--xmas-gold-light);border:1px solid rgba(201,168,76,.38);border-radius:2px;background:rgba(20,17,11,.9)}
      @media(max-width:600px){.xmas-header-chip{display:none!important}}
      .xmas-footer-ornament{display:flex;align-items:center;gap:14px;margin-bottom:24px}
      .xmas-footer-line{flex:1;height:1px;background:linear-gradient(90deg,transparent,rgba(201,168,76,.4),transparent)}
      .xmas-footer-emblem{font-style:italic;font-size:13px;color:var(--xmas-gold-light);letter-spacing:.08em;text-align:center}
    `;
    document.head.appendChild(st);
  }

  function ensureCssVars(theme) {
    const root = document.documentElement;
    if (!root || !root.style) return;
    const st = theme?.style || DEFAULT_CLIENT_THEME.style;
    root.style.setProperty('--xmas-accent', st.accentColor || '#C9A84C');
    root.style.setProperty('--xmas-gold-light', st.lightGoldColor || '#E8C97A');
    root.style.setProperty('--xmas-glow', st.glowColor || '#D4AF37');
    root.style.setProperty('--xmas-badge-bg', st.badgeBgColor || '#14110B');
    root.style.setProperty('--xmas-badge-text', st.badgeTextColor || '#E8C97A');
    root.style.setProperty('--xmas-pine', st.pineTintColor || '#1E3326');
    root.style.setProperty('--xmas-crimson', st.crimsonAccentColor || '#6B1D26');
    const op = Number(theme?.heroBanner?.overlayOpacity);
    root.style.setProperty('--xmas-hero-overlay', String(Number.isFinite(op) ? op : 0.62));
  }

  function ensureAmbientParticles() {
    let layer = document.getElementById('xmas-ambient-layer');
    const shouldShow =
      runtimeState.isActiveNow &&
      (isElementEnabled('goldStars') || isElementEnabled('particles') || isElementEnabled('snowflakes'));

    if (!shouldShow) {
      if (layer) layer.style.display = 'none';
      return;
    }

    if (!layer) {
      layer = document.createElement('div');
      layer.id = 'xmas-ambient-layer';
      layer.setAttribute('aria-hidden', 'true');
      document.body.appendChild(layer);
    }
    layer.style.display = '';

    const intensity = runtimeState.theme?.style?.intensity || 'luxe';
    const isMobile = typeof window.innerWidth === 'number' && window.innerWidth <= 768;
    const scale = intensity === 'subtle' ? 0.5 : intensity === 'festive' ? 1.25 : 1;
    const starCount = Math.max(2, Math.round((isMobile ? 4 : 8) * scale));
    const particleCount = Math.max(3, Math.round((isMobile ? 6 : 12) * scale));
    const snowCount = Math.max(3, Math.round((isMobile ? 6 : 11) * scale));

    const sig = `${starCount}|${particleCount}|${snowCount}|${isElementEnabled('goldStars')}|${isElementEnabled('particles')}|${isElementEnabled('snowflakes')}`;
    if (layer.dataset.renderSig === sig) return;
    layer.dataset.renderSig = sig;

    const nodes = [];
    if (isElementEnabled('goldStars')) {
      const starPositions = [
        [8, 16], [19, 44], [32, 22], [47, 14], [61, 29], [74, 18], [86, 38], [93, 21],
        [14, 72], [82, 68], [52, 82], [28, 86]
      ];
      for (let i = 0; i < Math.min(starCount, starPositions.length); i++) {
        const [left, top] = starPositions[i];
        const delay = (i * 0.65).toFixed(2);
        const dur = (3.4 + (i % 4) * 0.7).toFixed(2);
        const size = 9 + (i % 3) * 3;
        nodes.push(
          `<span class="xmas-amb-star" style="left:${left}%;top:${top}%;width:${size}px;height:${size}px;animation-delay:${delay}s;animation-duration:${dur}s">✦</span>`
        );
      }
    }

    if (isElementEnabled('particles')) {
      for (let i = 0; i < particleCount; i++) {
        const left = ((i * 19 + 7) % 94) + 3;
        const top = ((i * 23 + 11) % 88) + 6;
        const size = 3 + (i % 3) * 1.5;
        const delay = (i * 0.48).toFixed(2);
        const dur = (6.5 + (i % 5) * 1.2).toFixed(2);
        nodes.push(
          `<span class="xmas-amb-particle" style="left:${left}%;top:${top}%;width:${size}px;height:${size}px;animation-delay:${delay}s;animation-duration:${dur}s"></span>`
        );
      }
    }

    if (isElementEnabled('snowflakes')) {
      for (let i = 0; i < snowCount; i++) {
        const left = ((i * 17 + 5) % 96) + 2;
        const size = 3 + (i % 3) * 1.2;
        const delay = (i * 0.9).toFixed(2);
        const dur = (9.5 + (i % 5) * 1.8).toFixed(2);
        nodes.push(
          `<span class="xmas-amb-snow" style="left:${left}%;width:${size}px;height:${size}px;animation-delay:-${delay}s;animation-duration:${dur}s"></span>`
        );
      }
    }

    layer.innerHTML = nodes.join('');
  }

  function renderHeaderDecoration() {
    const navEl = document.getElementById('navbar') || document.querySelector('header.nav, nav.nav');
    if (!navEl) return;

    let garland = document.getElementById('xmas-nav-garland');
    const showGarland = runtimeState.isActiveNow && isElementEnabled('headerDecor') && isElementEnabled('garlands');
    if (showGarland) {
      if (!garland) {
        garland = document.createElement('div');
        garland.id = 'xmas-nav-garland';
        garland.setAttribute('aria-hidden', 'true');
        garland.innerHTML = `
          <svg viewBox="0 0 1200 18" preserveAspectRatio="none" focusable="false">
            <path d="M0 1 Q150 13 300 2 T600 2 T900 2 T1200 1" fill="none" stroke="var(--xmas-accent, #C9A84C)" stroke-opacity="0.55" stroke-width="1.1"></path>
            <circle cx="90" cy="7" r="1.9" fill="var(--xmas-gold-light, #E8C97A)" class="xmas-bulb"></circle>
            <circle cx="215" cy="6" r="1.6" fill="var(--xmas-accent, #C9A84C)" class="xmas-bulb xmas-bulb-b"></circle>
            <circle cx="380" cy="7" r="2.0" fill="var(--xmas-gold-light, #E8C97A)" class="xmas-bulb"></circle>
            <circle cx="520" cy="6" r="1.6" fill="var(--xmas-accent, #C9A84C)" class="xmas-bulb xmas-bulb-b"></circle>
            <circle cx="690" cy="7" r="2.0" fill="var(--xmas-gold-light, #E8C97A)" class="xmas-bulb"></circle>
            <circle cx="845" cy="6" r="1.6" fill="var(--xmas-accent, #C9A84C)" class="xmas-bulb xmas-bulb-b"></circle>
            <circle cx="1010" cy="7" r="2.0" fill="var(--xmas-gold-light, #E8C97A)" class="xmas-bulb"></circle>
            <circle cx="1130" cy="6" r="1.6" fill="var(--xmas-accent, #C9A84C)" class="xmas-bulb xmas-bulb-b"></circle>
          </svg>`;
        navEl.appendChild(garland);
      }
      garland.style.display = '';
    } else if (garland) {
      garland.style.display = 'none';
    }

    const navInner = navEl.querySelector('.nav-inner');
    const navLogo = navInner?.querySelector('.nav-logo');
    let chip = document.getElementById('xmas-header-chip');
    const currentLang = activeLang();
    const labelText = currentLang === 'en'
      ? (runtimeState.theme?.headerDecor?.enLabel || 'Holiday Edition')
      : (runtimeState.theme?.headerDecor?.frLabel || 'Édition Noël');
    const showHeaderChip = runtimeState.isActiveNow && isElementEnabled('headerDecor') && Boolean(labelText);

    if (showHeaderChip && navLogo && navLogo.parentNode) {
      if (!chip) {
        chip = document.createElement('span');
        chip.id = 'xmas-header-chip';
        chip.className = 'xmas-header-chip';
        navLogo.insertAdjacentElement('afterend', chip);
      }
      chip.innerHTML = `<span class="xmas-chip-star" aria-hidden="true">✦</span><span>${escHtml(labelText)}</span>`;
      chip.style.display = '';
    } else if (chip) {
      chip.style.display = 'none';
    }
  }

  function renderHeroChristmasDecoration() {
    const hero = document.getElementById('hero');
    if (!hero) return;

    const backdrop = document.getElementById('xmas-hero-backdrop');
    const backdropImg = document.getElementById('xmas-hero-bg-img');
    const heroCard = document.getElementById('xmas-hero-edition-card');
    const pineCorners = hero.querySelectorAll('.xmas-hero-pine');
    const heroConfig = runtimeState.theme?.heroBanner || DEFAULT_CLIENT_THEME.heroBanner;
    const showHero = runtimeState.isActiveNow && isElementEnabled('heroBanner') && heroConfig.visible !== false;

    if (backdrop) {
      backdrop.style.display = showHero ? '' : 'none';
    }
    if (backdropImg && showHero) {
      const nextBg = heroConfig.imageUrl || DEFAULT_CLIENT_THEME.heroBanner.imageUrl;
      if (backdropImg.getAttribute('src') !== nextBg) {
        backdropImg.setAttribute('src', nextBg);
      }
    }
    pineCorners.forEach((el) => {
      el.style.display = showHero && isElementEnabled('pineBranches') ? '' : 'none';
    });

    if (heroCard) {
      if (!showHero) {
        heroCard.style.display = 'none';
      } else {
        heroCard.style.display = '';
        const l = activeLang();
        const loc = heroConfig[l] || heroConfig.fr || DEFAULT_CLIENT_THEME.heroBanner.fr;
        const setTxt = (id, val) => {
          const el = document.getElementById(id);
          if (el) {
            el.textContent = val || '';
            el.style.display = val ? '' : 'none';
          }
        };
        setTxt('xmas-hero-kicker', loc.kicker);
        setTxt('xmas-hero-title', loc.title);
        setTxt('xmas-hero-subtitle', loc.subtitle);
        setTxt('xmas-hero-badge', loc.badge);
        setTxt('xmas-hero-cta-primary', loc.ctaLabel || (l === 'en' ? 'Explore Gift Selection' : 'Découvrir les idées cadeaux'));
        setTxt('xmas-hero-footnote', loc.footnote);

        const thumb = document.getElementById('xmas-hero-card-img');
        if (thumb) {
          const src = heroConfig.cardImageUrl || DEFAULT_CLIENT_THEME.heroBanner.cardImageUrl;
          if (src) {
            if (thumb.getAttribute('src') !== src) thumb.setAttribute('src', src);
            thumb.style.display = '';
          } else {
            thumb.style.display = 'none';
          }
        }
      }
    }

    // Promo corner stars on #hero-promo-card
    const promoCard = document.getElementById('hero-promo-card');
    if (promoCard) {
      let corner = promoCard.querySelector('.xmas-promo-corner-star');
      if (runtimeState.isActiveNow && isElementEnabled('promoDecor') && isElementEnabled('goldStars')) {
        if (!corner) {
          corner = document.createElement('span');
          corner.className = 'xmas-promo-corner-star';
          corner.setAttribute('aria-hidden', 'true');
          corner.textContent = '✦';
          promoCard.appendChild(corner);
        }
        corner.style.display = '';
      } else if (corner) {
        corner.style.display = 'none';
      }
    }
  }

  function renderPromoAndConcoursDecorations() {
    const l = activeLang();
    const promoBanner = document.querySelector('#page-home .promo-banner');
    if (promoBanner) {
      const showPromoDecor = runtimeState.isActiveNow && isElementEnabled('promoDecor');
      promoBanner.classList.toggle('xmas-promo-framed', showPromoDecor);
      let tag = document.getElementById('xmas-promo-banner-tag');
      let note = document.getElementById('xmas-promo-banner-note');
      const pCfg = runtimeState.theme?.promoBannerDecor || DEFAULT_CLIENT_THEME.promoBannerDecor;
      const tagTxt = l === 'en' ? pCfg.enTag : pCfg.frTag;
      const noteTxt = l === 'en' ? pCfg.enNote : pCfg.frNote;

      if (showPromoDecor && tagTxt) {
        const promoTextBox = promoBanner.querySelector('.promo-text');
        if (!tag && promoTextBox) {
          tag = document.createElement('div');
          tag.id = 'xmas-promo-banner-tag';
          tag.className = 'xmas-promo-tag';
          promoTextBox.prepend(tag);
        }
        if (tag) {
          tag.innerHTML = `<span aria-hidden="true">✦</span> ${escHtml(tagTxt)}`;
          tag.style.display = '';
        }
      } else if (tag) {
        tag.style.display = 'none';
      }

      if (showPromoDecor && noteTxt) {
        const promoTextBox = promoBanner.querySelector('.promo-text');
        if (!note && promoTextBox) {
          note = document.createElement('div');
          note.id = 'xmas-promo-banner-note';
          note.className = 'xmas-promo-subnote';
          promoTextBox.appendChild(note);
        }
        if (note) {
          note.textContent = noteTxt;
          note.style.display = '';
        }
      } else if (note) {
        note.style.display = 'none';
      }
    }

    // Concours highlight section on Home
    const concoursSection = document.getElementById('xmas-concours-highlight');
    if (concoursSection) {
      const showConcours = runtimeState.isActiveNow && isElementEnabled('concoursDecor');
      concoursSection.style.display = showConcours ? '' : 'none';
      if (showConcours) {
        const cCfg = runtimeState.theme?.concoursDecor || DEFAULT_CLIENT_THEME.concoursDecor;
        const badgeEl = document.getElementById('xmas-concours-badge');
        const titleEl = document.getElementById('xmas-concours-title');
        const noteEl = document.getElementById('xmas-concours-note');
        const ctaEl = document.getElementById('xmas-concours-cta');
        if (badgeEl) badgeEl.textContent = (l === 'en' ? cCfg.enBadge : cCfg.frBadge) || '';
        if (titleEl) {
          titleEl.innerHTML = l === 'en'
            ? 'Grand <em>Holiday Contest</em>'
            : 'Grand <em>Jeu Concours des Fêtes</em>';
        }
        if (noteEl) noteEl.textContent = (l === 'en' ? cCfg.enNote : cCfg.frNote) || '';
        if (ctaEl) ctaEl.textContent = l === 'en' ? 'Enter the Contest →' : 'Participer au Concours →';
      }
    }
  }

  function renderFooterDecoration() {
    const footer = document.querySelector('footer');
    if (!footer) return;

    const showFooter = runtimeState.isActiveNow && isElementEnabled('footerDecor');
    footer.classList.toggle('xmas-footer-active', showFooter);

    let strip = document.getElementById('xmas-footer-ornament');
    const fCfg = runtimeState.theme?.footerDecor || DEFAULT_CLIENT_THEME.footerDecor;
    const note = activeLang() === 'en' ? fCfg.enNote : fCfg.frNote;

    if (showFooter && note) {
      const container = footer.querySelector('.container') || footer;
      if (!strip) {
        strip = document.createElement('div');
        strip.id = 'xmas-footer-ornament';
        strip.className = 'xmas-footer-ornament';
        container.prepend(strip);
      }
      strip.innerHTML = `
        <span class="xmas-footer-line"></span>
        <span class="xmas-footer-emblem">✦ ${escHtml(note)} ✦</span>
        <span class="xmas-footer-line"></span>`;
      strip.style.display = '';
    } else if (strip) {
      strip.style.display = 'none';
    }
  }

  function resolveBadgeForProduct(product, cardIndex) {
    if (!isElementEnabled('productBadges') || !product || !product.id) return null;
    const theme = runtimeState.theme || DEFAULT_CLIENT_THEME;
    const badgesDict = theme.badges || DEFAULT_CLIENT_THEME.badges;
    const assignments = theme.productAssignments || {};
    const l = activeLang();

    const assigned = assignments[String(product.id)];
    if (assigned && assigned.badgeKey && badgesDict[assigned.badgeKey]) {
      const def = badgesDict[assigned.badgeKey];
      const text = (l === 'en' ? assigned.customEN : assigned.customFR) || (l === 'en' ? def.en : def.fr);
      return { key: assigned.badgeKey, icon: def.icon || '✦', text };
    }

    if (theme.highlightTopProducts === false) return null;
    // Automatic tasteful default highlights when no manual override disables them
    if (product.type === 'bundle') {
      const def = badgesDict.gift_idea || DEFAULT_CLIENT_THEME.badges.gift_idea;
      return { key: 'gift_idea', icon: def.icon || '◈', text: l === 'en' ? def.en : def.fr };
    }
    const idx = Number(cardIndex);
    if (Number.isFinite(idx) && idx >= 0 && idx < 4) {
      const autoKey = idx === 0 ? 'christmas_selection' : idx === 1 ? 'ideal_gift' : idx === 2 ? 'holiday_edition' : 'christmas_selection';
      const def = badgesDict[autoKey] || DEFAULT_CLIENT_THEME.badges.christmas_selection;
      return { key: autoKey, icon: def.icon || '✦', text: l === 'en' ? def.en : def.fr };
    }
    return null;
  }

  window.renderChristmasProductBadge = function (product, cardIndex = 99) {
    const info = resolveBadgeForProduct(product, cardIndex);
    if (!info || !info.text) return '';
    return `<div class="xmas-product-badge" data-xmas-badge="${escHtml(info.key)}"><span class="xmas-badge-icon" aria-hidden="true">${escHtml(info.icon)}</span><span>${escHtml(info.text)}</span></div>`;
  };

  function applyChristmasTheme(inputTheme, opts = {}) {
    const theme = inputTheme && typeof inputTheme === 'object' ? inputTheme : DEFAULT_CLIENT_THEME;
    runtimeState.theme = theme;
    runtimeState.isPreviewMode = Boolean(opts.isPreview);

    if (typeof opts.isActiveNow === 'boolean') {
      runtimeState.isActiveNow = opts.isActiveNow;
      runtimeState.scheduleStatus = opts.scheduleStatus || (opts.isActiveNow ? 'active' : 'disabled');
    } else {
      const evalRes = evaluateClientSchedule(theme);
      runtimeState.isActiveNow = evalRes.isActiveNow;
      runtimeState.scheduleStatus = evalRes.scheduleStatus;
    }

    ensureBaseChristmasStyles();
    ensureCssVars(theme);

    const body = document.body;
    if (body && body.classList) {
      body.classList.toggle('emil-xmas-active', runtimeState.isActiveNow);
      const reducedMotion = Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
      body.classList.toggle('emil-xmas-no-anim', !runtimeState.isActiveNow || theme.animationsEnabled === false || reducedMotion);
      const intensity = theme.style?.intensity || 'luxe';
      body.classList.toggle('xmas-intensity-subtle', intensity === 'subtle');
      body.classList.toggle('xmas-intensity-luxe', intensity === 'luxe');
      body.classList.toggle('xmas-intensity-festive', intensity === 'festive');

      ELEMENT_META.forEach(({ key }) => {
        body.classList.toggle(`xmas-el-${key}`, isElementEnabled(key));
      });
    }

    renderHeaderDecoration();
    renderHeroChristmasDecoration();
    renderPromoAndConcoursDecorations();
    renderFooterDecoration();
    ensureAmbientParticles();

    if (opts.rerenderCatalog !== false && typeof window.renderAll === 'function' && !window.adminLoggedIn) {
      // Avoid disrupting active admin form while typing; only re-render public grids
      try {
        if (typeof window.renderHomePage === 'function') window.renderHomePage();
        if (typeof window.renderShopPage === 'function' && window.currentPage === 'shop') window.renderShopPage();
      } catch (_) {}
    }
  }
  window.applyChristmasTheme = applyChristmasTheme;

  async function loadChristmasPublicTheme() {
    const params = new URLSearchParams(window.location.search || '');
    if (params.get('xmasPreview') === '1') {
      runtimeState.isPreviewMode = true;
    }
    try {
      const res = await fetch(apiUrl('/api/christmas-theme'), {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store'
      });
      if (!res.ok) return null;
      const data = await res.json().catch(() => null);
      if (data && data.ok && data.theme) {
        if (!runtimeState.isPreviewMode || !window.__emilXmasPreviewPayloadReceived) {
          applyChristmasTheme(data.theme, {
            isActiveNow: data.isActiveNow,
            scheduleStatus: data.scheduleStatus,
            isPreview: runtimeState.isPreviewMode,
            rerenderCatalog: true
          });
        }
        return data;
      }
    } catch (_) {}
    return null;
  }
  window.loadChristmasPublicTheme = loadChristmasPublicTheme;

  // Listen for live admin draft preview inside isolated iframe (?xmasPreview=1)
  window.addEventListener('message', (event) => {
    if (event.origin !== window.location.origin) return;
    const msg = event.data;
    if (!msg || msg.type !== 'EMIL_XMAS_PREVIEW_DRAFT' || !msg.draft) return;
    const params = new URLSearchParams(window.location.search || '');
    if (params.get('xmasPreview') !== '1') return;

    window.__emilXmasPreviewPayloadReceived = true;
    runtimeState.previewLangOverride = msg.previewLang === 'en' ? 'en' : (msg.previewLang === 'fr' ? 'fr' : null);
    if (runtimeState.previewLangOverride && typeof window.applyTR === 'function') {
      try {
        window.lang = runtimeState.previewLangOverride;
        window.applyTR();
      } catch (_) {}
    }
    const evalRes = evaluateClientSchedule(msg.draft);
    applyChristmasTheme(msg.draft, {
      isActiveNow: evalRes.isActiveNow,
      scheduleStatus: evalRes.scheduleStatus,
      isPreview: true,
      rerenderCatalog: true
    });
  });

  // Re-apply Christmas texts on language switch
  window.addEventListener('DOMContentLoaded', () => {
    const langBtn = document.getElementById('lang-toggle');
    if (langBtn && !langBtn.dataset.xmasLangHooked) {
      langBtn.dataset.xmasLangHooked = '1';
      langBtn.addEventListener('click', () => {
        setTimeout(() => {
          applyChristmasTheme(runtimeState.theme, {
            isActiveNow: runtimeState.isActiveNow,
            scheduleStatus: runtimeState.scheduleStatus,
            isPreview: runtimeState.isPreviewMode,
            rerenderCatalog: false
          });
        }, 15);
      });
    }
  });

  // =========================================================================
  // ADMIN PANEL: CHRISTMAS THEME MANAGER (Draft / Preview / Publish / Schedule)
  // =========================================================================

  const adminState = {
    draft: null,
    published: null,
    hasUnpublishedChanges: false,
    dirtyLocal: false,
    busy: false,
    previewLang: 'fr',
    previewViewport: 'desktop',
    restoreArmed: false
  };
  window.__emilChristmasAdminState = adminState;

  function setAdminFeedback(type, msg) {
    const box = document.getElementById('xmas-adm-feedback');
    if (!box) return;
    if (!msg) {
      box.className = 'pb-feedback';
      box.textContent = '';
      return;
    }
    box.className = 'pb-feedback show ' + (type || 'info');
    box.textContent = msg;
  }

  function setAdminBusy(busy, label) {
    adminState.busy = Boolean(busy);
    ['xmas-btn-save-draft', 'xmas-btn-publish', 'xmas-btn-discard', 'xmas-btn-restore-normal', 'xmas-btn-reload'].forEach((id) => {
      const btn = document.getElementById(id);
      if (btn) btn.disabled = adminState.busy;
    });
    const statusTxt = document.getElementById('xmas-adm-busy-note');
    if (statusTxt) statusTxt.textContent = busy ? (label || 'Synchronisation en cours...') : '';
  }

  function updateAdminStatusBadges() {
    const liveBadge = document.getElementById('xmas-adm-live-badge');
    const syncBadge = document.getElementById('xmas-adm-sync-badge');
    const metaInfo = document.getElementById('xmas-adm-meta-info');
    const pub = adminState.published;
    const draft = adminState.draft;

    if (liveBadge && pub) {
      const ev = evaluateClientSchedule(pub);
      const map = {
        active: { cls: 'active', label: 'ACTIF SUR LA BOUTIQUE' },
        scheduled_active: { cls: 'active', label: 'ACTIF (PLANIFICATION EN COURS)' },
        scheduled: { cls: 'ended', label: 'PLANIFIÉ (EN ATTENTE DU DÉBUT)' },
        expired: { cls: 'ended', label: 'EXPIRÉ (AUTO-DÉSACTIVÉ)' },
        disabled: { cls: 'disabled', label: 'DÉSACTIVÉ (THÈME NORMAL)' }
      };
      const info = map[ev.scheduleStatus] || map.disabled;
      liveBadge.innerHTML = `<span class="promo-status-tag ${info.cls}">${escHtml(info.label)}</span>`;
    }

    if (syncBadge) {
      if (adminState.dirtyLocal) {
        syncBadge.innerHTML = `<span class="promo-status-tag" style="background:rgba(230,126,34,.18);color:#F39C12;border:1px solid rgba(230,126,34,.45)">MODIFICATIONS LOCALES NON ENREGISTRÉES</span>`;
      } else if (adminState.hasUnpublishedChanges) {
        syncBadge.innerHTML = `<span class="promo-status-tag" style="background:rgba(201,168,76,.16);color:var(--gold-light);border:1px solid rgba(201,168,76,.5)">BROUILLON EN ATTENTE DE PUBLICATION</span>`;
      } else {
        syncBadge.innerHTML = `<span class="promo-status-tag active">PUBLIÉ &amp; SYNCHRONISÉ</span>`;
      }
    }

    if (metaInfo && draft && pub) {
      const pubDate = pub.publishedAt ? new Date(pub.publishedAt).toLocaleString('fr-FR') : 'Configuration initiale';
      metaInfo.textContent = `Brouillon v${draft.version || 1} · Version publiée #${pub.publishedVersion || 1} · Publié le : ${pubDate}`;
    }
  }

  function populateAdminEditor(draft) {
    if (!draft) return;
    const d = draft;
    const setCheck = (id, val) => { const el = document.getElementById(id); if (el) el.checked = Boolean(val); };
    const setVal = (id, val) => { const el = document.getElementById(id); if (el) el.value = val ?? ''; };

    setCheck('xmas-enabled', d.enabled);
    setCheck('xmas-animations', d.animationsEnabled !== false);
    setCheck('xmas-highlight-top', d.highlightTopProducts !== false);
    setVal('xmas-intensity', d.style?.intensity || 'luxe');

    ELEMENT_META.forEach(({ key }) => {
      setCheck(`xmas-el-${key}`, d.elements?.[key] !== false);
    });

    setCheck('xmas-sch-auto-act', d.schedule?.autoActivate);
    setCheck('xmas-sch-auto-deact', d.schedule?.autoDeactivate);
    setVal('xmas-sch-start', (d.schedule?.startAt || '').slice(0, 16));
    setVal('xmas-sch-end', (d.schedule?.endAt || '').slice(0, 16));
    setVal('xmas-sch-tz', d.schedule?.timezone || 'Africa/Douala');

    setVal('xmas-hero-img', d.heroBanner?.imageUrl || '');
    setVal('xmas-hero-card-img', d.heroBanner?.cardImageUrl || '');
    setCheck('xmas-hero-visible', d.heroBanner?.visible !== false);
    setVal('xmas-hero-opacity', String(d.heroBanner?.overlayOpacity ?? 0.62));
    const opLabel = document.getElementById('xmas-hero-opacity-val');
    if (opLabel) opLabel.textContent = `${Math.round((d.heroBanner?.overlayOpacity ?? 0.62) * 100)}%`;

    ['accentColor', 'lightGoldColor', 'glowColor', 'badgeBgColor', 'badgeTextColor', 'pineTintColor', 'crimsonAccentColor'].forEach((ck) => {
      const val = d.style?.[ck] || DEFAULT_CLIENT_THEME.style[ck];
      setVal(`xmas-col-${ck}`, val);
      setVal(`xmas-hex-${ck}`, val);
    });

    ['fr', 'en'].forEach((l) => {
      const h = d.heroBanner?.[l] || {};
      setVal(`xmas-hero-${l}-kicker`, h.kicker || '');
      setVal(`xmas-hero-${l}-title`, h.title || '');
      setVal(`xmas-hero-${l}-subtitle`, h.subtitle || '');
      setVal(`xmas-hero-${l}-badge`, h.badge || '');
      setVal(`xmas-hero-${l}-cta`, h.ctaLabel || '');
      setVal(`xmas-hero-${l}-cta2`, h.secondaryCtaLabel || '');
      setVal(`xmas-hero-${l}-footnote`, h.footnote || '');
    });

    setVal('xmas-hdr-fr', d.headerDecor?.frLabel || '');
    setVal('xmas-hdr-en', d.headerDecor?.enLabel || '');
    setVal('xmas-ftr-fr', d.footerDecor?.frNote || '');
    setVal('xmas-ftr-en', d.footerDecor?.enNote || '');
    setVal('xmas-prm-tag-fr', d.promoBannerDecor?.frTag || '');
    setVal('xmas-prm-tag-en', d.promoBannerDecor?.enTag || '');
    setVal('xmas-prm-note-fr', d.promoBannerDecor?.frNote || '');
    setVal('xmas-prm-note-en', d.promoBannerDecor?.enNote || '');
    setVal('xmas-cnc-badge-fr', d.concoursDecor?.frBadge || '');
    setVal('xmas-cnc-badge-en', d.concoursDecor?.enBadge || '');
    setVal('xmas-cnc-note-fr', d.concoursDecor?.frNote || '');
    setVal('xmas-cnc-note-en', d.concoursDecor?.enNote || '');

    BADGE_KEYS.forEach((bk) => {
      const b = d.badges?.[bk] || DEFAULT_CLIENT_THEME.badges[bk];
      setVal(`xmas-bdg-${bk}-fr`, b.fr || '');
      setVal(`xmas-bdg-${bk}-en`, b.en || '');
      setVal(`xmas-bdg-${bk}-icon`, b.icon || '');
    });

    renderAdminChristmasProductsTable();
    adminState.dirtyLocal = false;
    adminState.restoreArmed = false;
    updateRestoreButtonUi();
    updateAdminStatusBadges();
  }

  function readAdminEditorDraft() {
    const base = adminState.draft || DEFAULT_CLIENT_THEME;
    const isChecked = (id, fb) => {
      const el = document.getElementById(id);
      return el ? Boolean(el.checked) : Boolean(fb);
    };
    const getVal = (id, fb = '') => {
      const el = document.getElementById(id);
      return el ? String(el.value || '').trim() : fb;
    };

    const elements = {};
    ELEMENT_META.forEach(({ key }) => {
      elements[key] = isChecked(`xmas-el-${key}`, true);
    });

    const badges = {};
    BADGE_KEYS.forEach((bk) => {
      const def = DEFAULT_CLIENT_THEME.badges[bk];
      badges[bk] = {
        fr: getVal(`xmas-bdg-${bk}-fr`, def.fr) || def.fr,
        en: getVal(`xmas-bdg-${bk}-en`, def.en) || def.en,
        icon: getVal(`xmas-bdg-${bk}-icon`, def.icon)
      };
    });

    const style = {
      intensity: getVal('xmas-intensity', 'luxe') || 'luxe'
    };
    ['accentColor', 'lightGoldColor', 'glowColor', 'badgeBgColor', 'badgeTextColor', 'pineTintColor', 'crimsonAccentColor'].forEach((ck) => {
      const hex = getVal(`xmas-hex-${ck}`, '') || getVal(`xmas-col-${ck}`, DEFAULT_CLIENT_THEME.style[ck]);
      style[ck] = hex || DEFAULT_CLIENT_THEME.style[ck];
    });

    return {
      ...base,
      enabled: isChecked('xmas-enabled', true),
      animationsEnabled: isChecked('xmas-animations', true),
      highlightTopProducts: isChecked('xmas-highlight-top', true),
      elements,
      style,
      schedule: {
        autoActivate: isChecked('xmas-sch-auto-act', false),
        autoDeactivate: isChecked('xmas-sch-auto-deact', false),
        startAt: getVal('xmas-sch-start', ''),
        endAt: getVal('xmas-sch-end', ''),
        timezone: getVal('xmas-sch-tz', 'Africa/Douala') || 'Africa/Douala'
      },
      heroBanner: {
        visible: isChecked('xmas-hero-visible', true),
        imageUrl: getVal('xmas-hero-img', DEFAULT_CLIENT_THEME.heroBanner.imageUrl),
        cardImageUrl: getVal('xmas-hero-card-img', DEFAULT_CLIENT_THEME.heroBanner.cardImageUrl),
        overlayOpacity: Number(getVal('xmas-hero-opacity', '0.62')) || 0.62,
        fr: {
          kicker: getVal('xmas-hero-fr-kicker', ''),
          title: getVal('xmas-hero-fr-title', ''),
          subtitle: getVal('xmas-hero-fr-subtitle', ''),
          badge: getVal('xmas-hero-fr-badge', ''),
          ctaLabel: getVal('xmas-hero-fr-cta', ''),
          secondaryCtaLabel: getVal('xmas-hero-fr-cta2', ''),
          footnote: getVal('xmas-hero-fr-footnote', '')
        },
        en: {
          kicker: getVal('xmas-hero-en-kicker', ''),
          title: getVal('xmas-hero-en-title', ''),
          subtitle: getVal('xmas-hero-en-subtitle', ''),
          badge: getVal('xmas-hero-en-badge', ''),
          ctaLabel: getVal('xmas-hero-en-cta', ''),
          secondaryCtaLabel: getVal('xmas-hero-en-cta2', ''),
          footnote: getVal('xmas-hero-en-footnote', '')
        }
      },
      headerDecor: {
        frLabel: getVal('xmas-hdr-fr', ''),
        enLabel: getVal('xmas-hdr-en', '')
      },
      footerDecor: {
        frNote: getVal('xmas-ftr-fr', ''),
        enNote: getVal('xmas-ftr-en', '')
      },
      promoBannerDecor: {
        frTag: getVal('xmas-prm-tag-fr', ''),
        enTag: getVal('xmas-prm-tag-en', ''),
        frNote: getVal('xmas-prm-note-fr', ''),
        enNote: getVal('xmas-prm-note-en', '')
      },
      concoursDecor: {
        frBadge: getVal('xmas-cnc-badge-fr', ''),
        enBadge: getVal('xmas-cnc-badge-en', ''),
        frNote: getVal('xmas-cnc-note-fr', ''),
        enNote: getVal('xmas-cnc-note-en', '')
      },
      badges,
      productAssignments: { ...(adminState.draft?.productAssignments || {}) }
    };
  }

  function renderAdminChristmasProductsTable() {
    const tbody = document.getElementById('xmas-products-tbody');
    if (!tbody) return;
    const allProducts = typeof window.getValidProducts === 'function'
      ? window.getValidProducts()
      : (typeof products !== 'undefined' && Array.isArray(products) ? products : []);
    const q = String(document.getElementById('xmas-prod-search')?.value || '').trim().toLowerCase();
    const filter = allProducts.filter((p) => {
      if (!p || !p.id) return false;
      const name = String(p.nameFR || p.title_fr || p.nameEN || p.id).toLowerCase();
      return !q || name.includes(q);
    });

    const assignments = adminState.draft?.productAssignments || {};
    const badges = adminState.draft?.badges || DEFAULT_CLIENT_THEME.badges;

    tbody.innerHTML = filter.slice(0, 60).map((p) => {
      const pid = String(p.id);
      const cur = assignments[pid] || {};
      const selKey = cur.badgeKey || '';
      const thumb = typeof window.getProductDisplayImage === 'function' ? window.getProductDisplayImage(p) : '';
      return `
        <tr>
          <td>
            <div style="display:flex;align-items:center;gap:10px">
              ${thumb ? `<img src="${escHtml(thumb)}" alt="" style="width:36px;height:36px;object-fit:cover;border-radius:4px;border:1px solid rgba(201,168,76,.2)">` : ''}
              <div>
                <div style="font-size:12.5px;color:var(--light);font-weight:500">${escHtml(p.nameFR || p.title_fr || p.id)}</div>
                <div style="font-size:10px;color:var(--muted)">${escHtml(p.type === 'bundle' ? 'Pack' : 'Produit')}</div>
              </div>
            </div>
          </td>
          <td>
            <select class="admin-select xmas-prod-badge-sel" data-pid="${escHtml(pid)}" style="font-size:11.5px;padding:6px 10px" onchange="window.onChristmasProductAssignmentChange('${escHtml(pid)}', this.value)">
              <option value="">Automatique / Aucun</option>
              ${BADGE_KEYS.map((bk) => `<option value="${bk}" ${selKey === bk ? 'selected' : ''}>${escHtml(badges[bk]?.icon || '✦')} ${escHtml(badges[bk]?.fr || bk)}</option>`).join('')}
            </select>
          </td>
          <td>
            <input class="admin-input" style="font-size:11px;padding:6px 8px" maxlength="48" placeholder="Optionnel FR" value="${escHtml(cur.customFR || '')}" ${!selKey ? 'disabled' : ''} onchange="window.onChristmasProductCustomLabel('${escHtml(pid)}', 'customFR', this.value)">
          </td>
          <td>
            <input class="admin-input" style="font-size:11px;padding:6px 8px" maxlength="48" placeholder="Optional EN" value="${escHtml(cur.customEN || '')}" ${!selKey ? 'disabled' : ''} onchange="window.onChristmasProductCustomLabel('${escHtml(pid)}', 'customEN', this.value)">
          </td>
        </tr>`;
    }).join('') || `<tr><td colspan="4" style="text-align:center;color:var(--muted);padding:18px">Aucun produit trouvé</td></tr>`;
  }
  window.renderAdminChristmasProductsTable = renderAdminChristmasProductsTable;

  window.onChristmasProductAssignmentChange = function (pid, badgeKey) {
    if (!adminState.draft) return;
    const next = { ...(adminState.draft.productAssignments || {}) };
    if (!badgeKey) {
      delete next[pid];
    } else {
      const prev = next[pid] || {};
      next[pid] = {
        badgeKey,
        customFR: prev.customFR || '',
        customEN: prev.customEN || ''
      };
    }
    adminState.draft.productAssignments = next;
    adminState.dirtyLocal = true;
    renderAdminChristmasProductsTable();
    updateAdminStatusBadges();
    pushPreviewDraftToIframe();
  };

  window.onChristmasProductCustomLabel = function (pid, field, val) {
    if (!adminState.draft) return;
    const next = { ...(adminState.draft.productAssignments || {}) };
    if (!next[pid]) return;
    next[pid] = { ...next[pid], [field]: String(val || '').trim() };
    adminState.draft.productAssignments = next;
    adminState.dirtyLocal = true;
    updateAdminStatusBadges();
    pushPreviewDraftToIframe();
  };

  function installAdminListeners() {
    const section = document.getElementById('admin-christmas-manager');
    if (!section || section.dataset.xmasBound === '1') return;
    section.dataset.xmasBound = '1';

    section.addEventListener('input', (e) => {
      const t = e.target;
      if (!t || t.id === 'xmas-prod-search') return;
      if (t.id && t.id.startsWith('xmas-col-')) {
        const key = t.id.replace('xmas-col-', '');
        const hexEl = document.getElementById(`xmas-hex-${key}`);
        if (hexEl) hexEl.value = String(t.value || '').toUpperCase();
      } else if (t.id && t.id.startsWith('xmas-hex-')) {
        const key = t.id.replace('xmas-hex-', '');
        const colEl = document.getElementById(`xmas-col-${key}`);
        if (colEl && /^#[0-9a-fA-F]{6}$/.test(t.value)) colEl.value = t.value;
      } else if (t.id === 'xmas-hero-opacity') {
        const opLabel = document.getElementById('xmas-hero-opacity-val');
        if (opLabel) opLabel.textContent = `${Math.round(Number(t.value || 0.62) * 100)}%`;
      }
      adminState.dirtyLocal = true;
      updateAdminStatusBadges();
      pushPreviewDraftToIframe();
    });

    section.addEventListener('change', (e) => {
      const t = e.target;
      if (!t || t.id === 'xmas-prod-search') return;
      adminState.dirtyLocal = true;
      updateAdminStatusBadges();
      pushPreviewDraftToIframe();
    });
  }

  async function loadChristmasAdminSection(forceRefresh = true) {
    installAdminListeners();
    if (!window.__emilAdminToken) {
      setAdminFeedback('error', 'Session administrateur requise pour gérer le thème de Noël.');
      return null;
    }
    if (!forceRefresh && adminState.draft && adminState.dirtyLocal) {
      return adminState;
    }
    setAdminBusy(true, 'Chargement de la configuration Noël...');
    try {
      const res = await fetch(apiUrl('/api/admin/christmas-theme'), {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: 'Bearer ' + window.__emilAdminToken
        },
        cache: 'no-store'
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) {
        if (typeof window.emilHandleAdminUnauthorized === 'function') {
          window.emilHandleAdminUnauthorized(data?.error || 'Session administrateur expirée. Veuillez vous reconnecter.');
        }
        throw new Error('Session administrateur expirée. Veuillez vous reconnecter.');
      }
      if (!res.ok || !data.ok) {
        throw new Error(data?.error || `Erreur serveur HTTP ${res.status}`);
      }
      adminState.draft = data.draft;
      adminState.published = data.published;
      adminState.hasUnpublishedChanges = Boolean(data.hasUnpublishedChanges);
      populateAdminEditor(data.draft);
      const health = data.storageHealth;
      if (health && health.usingLocalFallbackOnly) {
        setAdminFeedback('error', '⚠️ Services cloud (Supabase et Firebase) indisponibles : la configuration utilise uniquement le cache local.');
      } else if (health && health.supabaseConfigured && !health.supabaseOk && health.firebaseOk) {
        setAdminFeedback('info', 'Mode dégradé : Supabase indisponible — synchronisation assurée via Firebase uniquement.');
      } else if (health && !health.coherent && (health.supabaseOk || health.firebaseOk)) {
        setAdminFeedback('info', 'Écart détecté entre Supabase et Firebase — la version publiée la plus récente a été chargée. Republiez pour resynchroniser.');
      } else {
        setAdminFeedback('', '');
      }
      return data;
    } catch (err) {
      setAdminFeedback('error', err?.message || 'Impossible de charger la configuration Noël.');
      return null;
    } finally {
      setAdminBusy(false);
    }
  }
  window.loadChristmasAdminSection = loadChristmasAdminSection;

  function applyHonestPersistenceFeedback(baseMessage, persistence) {
    const p = persistence || {};
    if (p.supabase && p.firebase) {
      setAdminFeedback('success', `${baseMessage} (Synchronisé Supabase + Firebase)`);
    } else if (p.supabase && !p.firebase) {
      setAdminFeedback('success', `${baseMessage} (Enregistré sur Supabase)`);
    } else if (!p.supabase && p.firebase) {
      setAdminFeedback('info', `${baseMessage} — Enregistré sur Firebase (Supabase indisponible).`);
    } else if (p.localStore) {
      setAdminFeedback('error', `${baseMessage} — ⚠️ Enregistré en cache local serveur uniquement (services cloud indisponibles).`);
    } else {
      setAdminFeedback('success', baseMessage);
    }
  }

  async function saveChristmasDraft() {
    if (!window.__emilAdminToken) {
      setAdminFeedback('error', 'Session administrateur expirée.');
      return false;
    }
    if (adminState.busy) return false;
    const draftPayload = readAdminEditorDraft();
    setAdminBusy(true, 'Enregistrement du brouillon...');
    setAdminFeedback('info', 'Enregistrement du brouillon en base de données...');
    try {
      const res = await fetch(apiUrl('/api/admin/christmas-theme/draft'), {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: 'Bearer ' + window.__emilAdminToken
        },
        body: JSON.stringify({
          expectedVersion: adminState.draft?.version,
          draft: draftPayload
        })
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) {
        if (typeof window.emilHandleAdminUnauthorized === 'function') {
          window.emilHandleAdminUnauthorized(data?.error || 'Session administrateur expirée. Veuillez vous reconnecter.');
        }
        throw new Error('Session administrateur expirée. Veuillez vous reconnecter.');
      }
      if (res.status === 409) {
        if (data.draft) {
          adminState.draft = data.draft;
          adminState.published = data.published;
          adminState.hasUnpublishedChanges = Boolean(data.hasUnpublishedChanges);
        }
        setAdminFeedback('error', data.error || 'Conflit de version : un autre administrateur a modifié le brouillon. Cliquez sur Recharger.');
        return false;
      }
      if (!res.ok || !data.ok) {
        throw new Error(data?.error || `Échec sauvegarde brouillon (HTTP ${res.status})`);
      }
      adminState.draft = data.draft;
      adminState.published = data.published;
      adminState.hasUnpublishedChanges = Boolean(data.hasUnpublishedChanges);
      populateAdminEditor(data.draft);
      applyHonestPersistenceFeedback('Brouillon enregistré (non encore publié sur le site public).', data.persistence);
      if (typeof window.showToast === 'function') window.showToast('Brouillon Noël enregistré', '✅');
      return true;
    } catch (err) {
      setAdminFeedback('error', err?.message || "Erreur lors de l'enregistrement du brouillon.");
      return false;
    } finally {
      setAdminBusy(false);
    }
  }
  window.saveChristmasDraft = saveChristmasDraft;

  async function publishChristmasTheme() {
    if (!window.__emilAdminToken) {
      setAdminFeedback('error', 'Session administrateur expirée.');
      return false;
    }
    if (adminState.busy) return false;
    const draftPayload = readAdminEditorDraft();
    setAdminBusy(true, 'Publication sur le site public...');
    setAdminFeedback('info', 'Publication en cours...');
    try {
      const res = await fetch(apiUrl('/api/admin/christmas-theme/publish'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: 'Bearer ' + window.__emilAdminToken
        },
        body: JSON.stringify({
          expectedVersion: adminState.draft?.version,
          draft: draftPayload
        })
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) {
        if (typeof window.emilHandleAdminUnauthorized === 'function') {
          window.emilHandleAdminUnauthorized(data?.error || 'Session administrateur expirée. Veuillez vous reconnecter.');
        }
        throw new Error('Session administrateur expirée. Veuillez vous reconnecter.');
      }
      if (res.status === 409) {
        setAdminFeedback('error', data.error || 'Conflit de version lors de la publication. Rechargez la version serveur.');
        return false;
      }
      if (!res.ok || !data.ok) {
        throw new Error(data?.error || `Échec de publication (HTTP ${res.status})`);
      }
      adminState.draft = data.draft;
      adminState.published = data.published;
      adminState.hasUnpublishedChanges = false;
      populateAdminEditor(data.draft);

      if (data.effective?.theme) {
        applyChristmasTheme(data.effective.theme, {
          isActiveNow: data.effective.isActiveNow,
          scheduleStatus: data.effective.scheduleStatus,
          rerenderCatalog: true
        });
      }
      if (typeof window.handleKeyUpdate === 'function') {
        window.handleKeyUpdate('christmasThemePublished', data.published, 'backend');
      }
      applyHonestPersistenceFeedback('Thème de Noël publié et synchronisé sur le site public.', data.persistence);
      if (typeof window.showToast === 'function') window.showToast('Édition de Noël publiée !', '🎄');
      return true;
    } catch (err) {
      setAdminFeedback('error', err?.message || 'Erreur lors de la publication.');
      return false;
    } finally {
      setAdminBusy(false);
    }
  }
  window.publishChristmasTheme = publishChristmasTheme;

  function updateRestoreButtonUi() {
    const btn = document.getElementById('xmas-btn-restore-normal');
    if (!btn) return;
    if (adminState.restoreArmed) {
      btn.textContent = '⚠️ Confirmer la restauration immédiate';
      btn.classList.add('admin-btn-danger');
    } else {
      btn.textContent = '🕊 Restaurer le thème normal';
      btn.classList.remove('admin-btn-danger');
    }
  }

  async function restoreNormalTheme() {
    if (!window.__emilAdminToken) {
      setAdminFeedback('error', 'Session administrateur expirée.');
      return false;
    }
    if (adminState.busy) return false;
    if (!adminState.restoreArmed) {
      adminState.restoreArmed = true;
      updateRestoreButtonUi();
      setAdminFeedback('info', 'Cliquez une seconde fois sur « Confirmer la restauration immédiate » pour désactiver Noël sur tout le site.');
      return false;
    }

    adminState.restoreArmed = false;
    updateRestoreButtonUi();
    setAdminBusy(true, 'Restauration du thème normal...');
    try {
      const res = await fetch(apiUrl('/api/admin/christmas-theme/restore-normal'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: 'Bearer ' + window.__emilAdminToken
        },
        body: JSON.stringify({
          expectedVersion: adminState.draft?.version
        })
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) {
        if (typeof window.emilHandleAdminUnauthorized === 'function') {
          window.emilHandleAdminUnauthorized(data?.error || 'Session administrateur expirée. Veuillez vous reconnecter.');
        }
        throw new Error('Session administrateur expirée. Veuillez vous reconnecter.');
      }
      if (res.status === 409) {
        setAdminFeedback('error', data.error || 'Conflit de version : rechargez avant de restaurer.');
        return false;
      }
      if (!res.ok || !data.ok) {
        throw new Error(data?.error || `Échec restauration (HTTP ${res.status})`);
      }
      adminState.draft = data.draft;
      adminState.published = data.published;
      adminState.hasUnpublishedChanges = false;
      populateAdminEditor(data.draft);

      if (data.effective?.theme) {
        applyChristmasTheme(data.effective.theme, {
          isActiveNow: data.effective.isActiveNow,
          scheduleStatus: data.effective.scheduleStatus,
          rerenderCatalog: true
        });
      }
      applyHonestPersistenceFeedback('Thème normal restauré immédiatement sur le site public.', data.persistence);
      if (typeof window.showToast === 'function') window.showToast('Thème normal restauré', '✅');
      return true;
    } catch (err) {
      setAdminFeedback('error', err?.message || 'Erreur lors de la restauration du thème normal.');
      return false;
    } finally {
      setAdminBusy(false);
    }
  }
  window.restoreNormalTheme = restoreNormalTheme;

  async function discardChristmasDraft() {
    if (!window.__emilAdminToken || adminState.busy) return false;
    setAdminBusy(true, 'Annulation du brouillon...');
    try {
      const res = await fetch(apiUrl('/api/admin/christmas-theme/discard-draft'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: 'Bearer ' + window.__emilAdminToken
        },
        body: JSON.stringify({})
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        throw new Error(data?.error || 'Impossible d’annuler le brouillon.');
      }
      adminState.draft = data.draft;
      adminState.published = data.published;
      adminState.hasUnpublishedChanges = false;
      populateAdminEditor(data.draft);
      setAdminFeedback('info', 'Brouillon réinitialisé à la dernière version publiée.');
      return true;
    } catch (err) {
      setAdminFeedback('error', err?.message || 'Échec réinitialisation du brouillon.');
      return false;
    } finally {
      setAdminBusy(false);
    }
  }
  window.discardChristmasDraft = discardChristmasDraft;

  function pushPreviewDraftToIframe() {
    const modal = document.getElementById('xmas-preview-modal');
    const iframe = document.getElementById('xmas-preview-frame');
    if (!modal || modal.style.display === 'none' || !iframe || !iframe.contentWindow) return;
    const draftPayload = readAdminEditorDraft();
    try {
      iframe.contentWindow.postMessage(
        {
          type: 'EMIL_XMAS_PREVIEW_DRAFT',
          draft: draftPayload,
          previewLang: adminState.previewLang
        },
        window.location.origin
      );
    } catch (_) {}
  }

  function openChristmasPreviewModal() {
    const modal = document.getElementById('xmas-preview-modal');
    const iframe = document.getElementById('xmas-preview-frame');
    if (!modal || !iframe) return;
    modal.style.display = 'flex';
    setChristmasPreviewViewport(adminState.previewViewport);
    const targetSrc = `index.html?xmasPreview=1&ts=${Date.now()}`;
    iframe.onload = () => {
      setTimeout(pushPreviewDraftToIframe, 120);
      setTimeout(pushPreviewDraftToIframe, 450);
    };
    iframe.src = targetSrc;
  }
  window.openChristmasPreviewModal = openChristmasPreviewModal;

  function closeChristmasPreviewModal() {
    const modal = document.getElementById('xmas-preview-modal');
    const iframe = document.getElementById('xmas-preview-frame');
    if (modal) modal.style.display = 'none';
    if (iframe) iframe.src = 'about:blank';
  }
  window.closeChristmasPreviewModal = closeChristmasPreviewModal;

  function setChristmasPreviewLang(l) {
    adminState.previewLang = l === 'en' ? 'en' : 'fr';
    const bFr = document.getElementById('xmas-prev-lang-fr');
    const bEn = document.getElementById('xmas-prev-lang-en');
    if (bFr) bFr.classList.toggle('admin-btn-ghost', adminState.previewLang !== 'fr');
    if (bEn) bEn.classList.toggle('admin-btn-ghost', adminState.previewLang !== 'en');
    pushPreviewDraftToIframe();
  }
  window.setChristmasPreviewLang = setChristmasPreviewLang;

  function setChristmasPreviewViewport(vp) {
    adminState.previewViewport = vp === 'mobile' ? 'mobile' : 'desktop';
    const iframe = document.getElementById('xmas-preview-frame');
    const bDesk = document.getElementById('xmas-prev-vp-desk');
    const bMob = document.getElementById('xmas-prev-vp-mob');
    if (bDesk) bDesk.classList.toggle('admin-btn-ghost', adminState.previewViewport !== 'desktop');
    if (bMob) bMob.classList.toggle('admin-btn-ghost', adminState.previewViewport !== 'mobile');
    if (iframe) {
      iframe.style.width = adminState.previewViewport === 'mobile' ? '390px' : '100%';
    }
  }
  window.setChristmasPreviewViewport = setChristmasPreviewViewport;

  window.setChristmasPresetImage = function (targetInputId, presetPath) {
    const el = document.getElementById(targetInputId);
    if (!el) return;
    el.value = presetPath;
    adminState.dirtyLocal = true;
    updateAdminStatusBadges();
    pushPreviewDraftToIframe();
  };

  window.uploadChristmasAdminImage = async function (fileInput, targetInputId) {
    if (typeof window.uploadAdminAsset === 'function') {
      await window.uploadAdminAsset(fileInput, targetInputId, 'christmas');
      adminState.dirtyLocal = true;
      updateAdminStatusBadges();
      pushPreviewDraftToIframe();
      return;
    }
    const file = fileInput?.files?.[0];
    if (!file) return;
    if (!window.__emilAdminToken) {
      setAdminFeedback('error', 'Session administrateur requise pour uploader une image.');
      return;
    }
    try {
      const reader = new FileReader();
      const dataUrl = await new Promise((resolve, reject) => {
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('Lecture du fichier impossible.'));
        reader.readAsDataURL(file);
      });
      const res = await fetch(apiUrl('/api/upload'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: 'Bearer ' + window.__emilAdminToken
        },
        body: JSON.stringify({ dataUrl, folder: 'christmas', name: file.name })
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok || !payload.ok || !payload.url) {
        throw new Error(payload?.error || 'Upload refusé par le serveur.');
      }
      const target = document.getElementById(targetInputId);
      if (target) target.value = payload.url;
      adminState.dirtyLocal = true;
      updateAdminStatusBadges();
      pushPreviewDraftToIframe();
      setAdminFeedback('success', 'Image téléversée et prête dans le brouillon.');
    } catch (err) {
      setAdminFeedback('error', err?.message || "Impossible d'uploader l'image.");
    } finally {
      if (fileInput) fileInput.value = '';
    }
  };

  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const bc = new BroadcastChannel('emil_realtime_sync');
      bc.onmessage = (ev) => {
        const msg = ev && ev.data;
        if (msg && msg.type === 'christmas_update') {
          loadChristmasPublicTheme().catch(() => {});
        }
      };
    } catch (_) {}
  }

  // Initial load right away on DOM ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      loadChristmasPublicTheme().catch(() => {});
    });
  } else {
    loadChristmasPublicTheme().catch(() => {});
  }
})();
