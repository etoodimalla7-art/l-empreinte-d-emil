/**
 * L'EMPREINTE D'EMIL — Administration centralisée Mon Compte & Jeu Concours
 * Piloté exclusivement via les routes serveur authentifiées (/api/admin/*).
 * Synchronisation temps réel bidirectionnelle (SSE + BroadcastChannel) & protection 409.
 */
(function () {
  'use strict';

  let acctOverview = null;
  let concOverview = null;
  let acctLoadSeq = 0;
  let concLoadSeq = 0;
  let loadedAcctVersion = null;
  let loadedRefVersion = null;
  let loadedConcVersion = null;
  let realtimeBound = false;
  let acctRefreshTimer = null;
  let concRefreshTimer = null;

  function escHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
  }

  function apiUrl(p) {
    if (typeof window.emilApiUrl === 'function') return window.emilApiUrl(p);
    return p;
  }

  function toastMsg(msg, icon = '✓') {
    if (typeof window.showToast === 'function') window.showToast(msg, icon);
  }

  function postRealtimeSync(type, action) {
    if (typeof window.__emilPostRealtimeBroadcast === 'function') {
      window.__emilPostRealtimeBroadcast(type, action);
      return;
    }
    if (typeof BroadcastChannel === 'function') {
      try {
        const ch = window.__emilRealtimeChannel || (window.__emilRealtimeChannel = new BroadcastChannel('emil_realtime_sync'));
        ch.postMessage({ type, action, source: 'main_admin', ts: Date.now() });
      } catch (_) {}
    }
  }

  function adminHeaders(extra = {}) {
    return {
      Accept: 'application/json',
      Authorization: 'Bearer ' + (window.__emilAdminToken || ''),
      ...extra
    };
  }

  async function adminJson(path, method = 'GET', body = null) {
    const sessionOk = typeof window.emilIsAdminSessionValid === 'function'
      ? window.emilIsAdminSessionValid()
      : Boolean(window.__emilAdminToken);
    if (!sessionOk || !window.__emilAdminToken) {
      if (typeof window.emilHandleAdminUnauthorized === 'function') {
        window.emilHandleAdminUnauthorized('Session administrateur expirée. Veuillez vous reconnecter.');
      }
      throw new Error('Connexion administrateur requise.');
    }
    const opts = {
      method,
      headers: adminHeaders(body !== null ? { 'Content-Type': 'application/json' } : {}),
      cache: 'no-store'
    };
    if (body !== null) opts.body = JSON.stringify(body);
    let res;
    try {
      res = await fetch(apiUrl(path), opts);
    } catch (netErr) {
      throw new Error(
        typeof window.emilFormatNetworkError === 'function'
          ? window.emilFormatNetworkError(netErr, 'Serveur ou réseau temporairement indisponible.')
          : 'Serveur ou réseau temporairement indisponible.'
      );
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      if (typeof window.emilHandleAdminUnauthorized === 'function') {
        window.emilHandleAdminUnauthorized(data?.error || 'Session administrateur expirée. Veuillez vous reconnecter.');
      }
      const err401 = new Error(data?.error || 'Session administrateur expirée. Veuillez vous reconnecter.');
      err401.status = 401;
      throw err401;
    }
    if (!res.ok || data.ok === false) {
      const err = new Error(data.error || `Erreur serveur (${res.status})`);
      err.status = res.status;
      err.conflict = Boolean(data.conflict || res.status === 409);
      err.currentVersion = data.currentVersion;
      err.currentUpdatedAt = data.currentUpdatedAt;
      throw err;
    }
    return data;
  }

  function isEditingSection(sectionId) {
    const active = document.activeElement;
    const sec = document.getElementById(sectionId);
    if (!active || !sec || !sec.contains(active)) return false;
    const tag = String(active.tagName || '').toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  }

  function ensureNoticeBanner(sectionId, bannerId) {
    const sec = document.getElementById(sectionId);
    if (!sec) return null;
    let banner = document.getElementById(bannerId);
    if (!banner) {
      banner = document.createElement('div');
      banner.id = bannerId;
      banner.style.cssText = 'display:none;margin-bottom:14px;padding:12px 14px;border-radius:8px;border:1px solid rgba(201,168,76,.45);background:rgba(201,168,76,.1);font-size:12px;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap';
      const anchor = sec.querySelector('.stats-grid') || sec.firstElementChild;
      if (anchor && anchor.parentNode === sec) {
        sec.insertBefore(banner, anchor);
      } else {
        sec.prepend(banner);
      }
    }
    return banner;
  }

  function clearNoticeBanner(bannerId) {
    const el = document.getElementById(bannerId);
    if (el) {
      el.dataset.conflictError = '0';
      el.style.display = 'none';
      el.innerHTML = '';
    }
  }

  function showConflictOrRemoteBanner(sectionId, bannerId, { title, message, reloadFn, forceFn }) {
    const el = ensureNoticeBanner(sectionId, bannerId);
    if (!el) return;
    el.dataset.conflictError = forceFn ? '1' : '0';
    el.style.display = 'flex';
    el.style.borderColor = forceFn ? 'rgba(217,83,79,.6)' : 'rgba(201,168,76,.45)';
    el.style.background = forceFn ? 'rgba(217,83,79,.12)' : 'rgba(201,168,76,.1)';
    el.innerHTML = `
      <div style="flex:1;min-width:220px">
        <strong style="color:${forceFn ? '#F87171' : 'var(--gold)'}">${escHtml(title)}</strong>
        <div style="color:var(--cream,#F5F0E8);opacity:.9;margin-top:2px">${escHtml(message)}</div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button type="button" class="admin-btn admin-btn-sm" data-banner-reload="1">↻ Actualiser les données</button>
        ${forceFn ? '<button type="button" class="admin-btn admin-btn-danger admin-btn-sm" data-banner-force="1">Écraser avec ma version</button>' : ''}
      </div>
    `;
    const rBtn = el.querySelector('[data-banner-reload]');
    if (rBtn && reloadFn) {
      rBtn.onclick = () => {
        clearNoticeBanner(bannerId);
        reloadFn();
      };
    }
    const fBtn = el.querySelector('[data-banner-force]');
    if (fBtn && forceFn) {
      fBtn.onclick = () => {
        clearNoticeBanner(bannerId);
        forceFn();
      };
    }
    try { el.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (_) {}
  }

  function bindRealtimeAdminSync() {
    if (realtimeBound) return;
    realtimeBound = true;

    const handleEvent = (evt) => {
      if (!evt || typeof evt !== 'object' || !window.__emilAdminToken) return;
      if (evt.source === 'main_admin') return;
      const type = String(evt.type || '');

      if (type === 'account_update' || (type === 'store_update' && ['accountConfig', 'orderStatuses', 'orders'].includes(evt.key))) {
        clearTimeout(acctRefreshTimer);
        acctRefreshTimer = setTimeout(() => {
          if (document.getElementById('adm-acct-conflict-banner')?.dataset?.conflictError === '1') return;
          if (isEditingSection('admin-account-admin')) {
            showConflictOrRemoteBanner('admin-account-admin', 'adm-acct-conflict-banner', {
              title: 'Mise à jour distante détectée',
              message: 'L’espace Mon Compte ou une commande vient d’être modifié(e) dans une autre session.',
              reloadFn: () => loadAdminAccountSection()
            });
          } else {
            loadAdminAccountSection().catch(() => {});
          }
        }, 120);
      }

      if (type === 'concours_update' || (type === 'store_update' && String(evt.key || '').startsWith('concours'))) {
        clearTimeout(concRefreshTimer);
        concRefreshTimer = setTimeout(() => {
          if (document.getElementById('adm-conc-conflict-banner')?.dataset?.conflictError === '1') return;
          if (isEditingSection('admin-concours-admin')) {
            showConflictOrRemoteBanner('admin-concours-admin', 'adm-conc-conflict-banner', {
              title: 'Mise à jour distante détectée',
              message: 'Le Jeu Concours vient d’être modifié depuis une autre session ou un participant.',
              reloadFn: () => loadAdminConcoursSection()
            });
          } else {
            loadAdminConcoursSection().catch(() => {});
          }
        }, 120);
      }
    };

    if (typeof BroadcastChannel === 'function') {
      try {
        const ch = window.__emilRealtimeChannel || (window.__emilRealtimeChannel = new BroadcastChannel('emil_realtime_sync'));
        ch.addEventListener('message', (e) => handleEvent(e?.data));
      } catch (_) {}
    }

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('emil:realtime-event', (e) => handleEvent(e?.detail));
    }

    if (typeof EventSource === 'function' && typeof window.initRealtimeEvents !== 'function') {
      const attachEs = () => {
        const existingEs = window.__emilSseSource;
        if (existingEs && existingEs.__emilAdminAcctHooked) return;
        const es = existingEs || (window.__emilSseSource = new EventSource(apiUrl('/api/realtime/events')));
        es.__emilAdminAcctHooked = true;
        const parseAndHandle = (ev) => {
          try { handleEvent(JSON.parse(ev.data || '{}')); } catch (_) {}
        };
        es.addEventListener('update', parseAndHandle);
        es.addEventListener('account_update', parseAndHandle);
        es.addEventListener('concours_update', parseAndHandle);
      };
      attachEs();
    }
  }

  async function uploadAdminAsset(fileInput, targetInputId, folder) {
    const file = fileInput?.files?.[0];
    if (!file) return;
    const sessionOk = typeof window.emilIsAdminSessionValid === 'function'
      ? window.emilIsAdminSessionValid()
      : Boolean(window.__emilAdminToken);
    if (!sessionOk || !window.__emilAdminToken) {
      if (typeof window.emilHandleAdminUnauthorized === 'function') {
        window.emilHandleAdminUnauthorized('Session administrateur expirée. Veuillez vous reconnecter.');
      } else {
        toastMsg('Session admin requise pour téléverser.', '⚠️');
      }
      return;
    }
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        let res;
        try {
          res = await fetch(apiUrl('/api/upload'), {
            method: 'POST',
            headers: adminHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
              dataUrl: String(reader.result || ''),
              folder: folder || 'editorial',
              name: `${folder || 'asset'}-${Date.now()}`
            })
          });
        } catch (netErr) {
          throw new Error(
            typeof window.emilFormatNetworkError === 'function'
              ? window.emilFormatNetworkError(netErr, 'Serveur ou réseau temporairement indisponible.')
              : 'Serveur ou réseau temporairement indisponible.'
          );
        }
        const data = await res.json().catch(() => ({}));
        if (res.status === 401) {
          if (typeof window.emilHandleAdminUnauthorized === 'function') {
            window.emilHandleAdminUnauthorized(data?.error || 'Session administrateur expirée. Veuillez vous reconnecter.');
          }
          throw new Error('Session administrateur expirée. Veuillez vous reconnecter.');
        }
        if (!res.ok || (!data.url && !data.imageUrl && !data.dataUrl)) {
          throw new Error(data.error || 'Téléversement refusé.');
        }
        const finalUrl = data.imageUrl || data.url || data.dataUrl;
        const input = document.getElementById(targetInputId);
        if (input) input.value = finalUrl;
        toastMsg('Image téléversée avec succès', '🖼️');
      } catch (err) {
        toastMsg(err.message || 'Erreur upload', '❌');
      } finally {
        fileInput.value = '';
      }
    };
    reader.readAsDataURL(file);
  }

  /* ════════════════════════════════════════════════════════════════
     1. MON COMPTE & CLIENTS ADMIN
     ════════════════════════════════════════════════════════════════ */

  async function loadAdminAccountSection() {
    bindRealtimeAdminSync();
    const kpiEl = document.getElementById('adm-acct-kpis');
    const custBody = document.getElementById('adm-acct-customers-tbody');
    if (!window.__emilAdminToken) {
      if (kpiEl) kpiEl.innerHTML = '<div style="color:var(--muted);font-size:12px">Connexion admin requise.</div>';
      return;
    }
    const reqSeq = ++acctLoadSeq;
    try {
      const nextOverview = await adminJson('/api/admin/account/overview');
      if (reqSeq !== acctLoadSeq) return;
      acctOverview = nextOverview;
      loadedAcctVersion = Number(acctOverview.version || acctOverview.config?.version || 1);
      loadedRefVersion = Number(acctOverview.referralsVersion || acctOverview.referrals?.version || 1);
      clearNoticeBanner('adm-acct-conflict-banner');

      const { config, stats, referrals } = acctOverview;

      if (kpiEl) {
        kpiEl.innerHTML = `
          <div class="promo-kpi-card"><div class="promo-kpi-label">Clients recensés</div><div class="promo-kpi-val">${Number(stats.totalCustomers || 0)}</div><div class="promo-kpi-sub">${Number(stats.registeredProfiles || 0)} profil(s) connecté(s)</div></div>
          <div class="promo-kpi-card"><div class="promo-kpi-label">Commandes liées</div><div class="promo-kpi-val">${Number(stats.totalOrders || 0)}</div><div class="promo-kpi-sub">Toutes sources confondues</div></div>
          <div class="promo-kpi-card"><div class="promo-kpi-label">Parrainages</div><div class="promo-kpi-val">${Number(stats.referralsCount || 0)}</div><div class="promo-kpi-sub">Invitations validées</div></div>
        `;
      }

      const setVal = (id, val) => { const el = document.getElementById(id); if (el) el.value = val ?? ''; };
      const setChk = (id, val) => { const el = document.getElementById(id); if (el) el.checked = Boolean(val); };

      setVal('adm-acct-banner-url', config.bannerImageUrl || '');
      setVal('adm-acct-eyebrow-fr', config.eyebrowFR || '');
      setVal('adm-acct-eyebrow-en', config.eyebrowEN || '');
      setVal('adm-acct-title-fr', config.bannerTitleFR || '');
      setVal('adm-acct-title-en', config.bannerTitleEN || '');
      setVal('adm-acct-sub-fr', config.bannerSubtitleFR || '');
      setVal('adm-acct-sub-en', config.bannerSubtitleEN || '');
      setChk('adm-acct-notice-active', config.noticeActive);
      setVal('adm-acct-notice-fr', config.noticeFR || '');
      setVal('adm-acct-notice-en', config.noticeEN || '');
      setVal('adm-acct-welcome-fr', config.welcomeBonusInfoFR || '');
      setVal('adm-acct-welcome-en', config.welcomeBonusInfoEN || '');
      setChk('adm-acct-show-dash', config.showDashboard !== false);
      setChk('adm-acct-show-orders', config.showOrders !== false);
      setChk('adm-acct-show-favs', config.showFavorites !== false);
      setChk('adm-acct-show-ref', config.showReferrals !== false);
      setChk('adm-acct-show-rev', config.showReviews !== false);

      const refCfg = referrals?.config || {};
      setVal('adm-acct-pts-parrain', refCfg.ptsParrain ?? 500);
      setVal('adm-acct-pts-filleul', refCfg.ptsFilleul ?? 200);
      setVal('adm-acct-val-pts', refCfg.valPts ?? 2000);

      renderAdminCustomersTable();
      renderAdminAccountOrdersTable();
    } catch (err) {
      if (custBody) custBody.innerHTML = `<tr><td colspan="6" style="color:var(--danger);padding:16px">${escHtml(err.message)}</td></tr>`;
    }
  }

  function renderAdminCustomersTable() {
    const tbody = document.getElementById('adm-acct-customers-tbody');
    if (!tbody || !acctOverview) return;
    const q = (document.getElementById('adm-acct-search')?.value || '').trim().toLowerCase();
    const list = (acctOverview.customers || []).filter(c =>
      !q ||
      (c.fullName || '').toLowerCase().includes(q) ||
      (c.phone || '').toLowerCase().includes(q) ||
      (c.city || '').toLowerCase().includes(q)
    );
    tbody.innerHTML = list.length ? list.map(c => `
      <tr>
        <td><strong>${escHtml(c.fullName)}</strong><div style="font-size:10px;color:var(--muted)">${escHtml(c.email || '—')}</div></td>
        <td>${escHtml(c.phone)}</td>
        <td>${escHtml(c.city || 'Douala')}${c.quartier ? ' · ' + escHtml(c.quartier) : ''}</td>
        <td><strong>${Number(c.ordersCount || 0)}</strong> cmd<div style="font-size:10px;color:var(--gold)">${Number(c.totalSpent || 0).toLocaleString('fr-FR')} FCFA</div></td>
        <td>${Number(c.favoritesCount || 0)} favori(s) · <span style="color:var(--gold)">${Number(c.points || 0)} pts</span></td>
        <td style="font-size:10px;color:var(--muted)">${c.lastOrderAt ? new Date(c.lastOrderAt).toLocaleDateString('fr-FR') : (c.lastLoginAt ? new Date(c.lastLoginAt).toLocaleDateString('fr-FR') : '—')}</td>
      </tr>
    `).join('') : '<tr><td colspan="6" style="text-align:center;color:var(--muted);padding:18px">Aucun client trouvé</td></tr>';
  }

  function renderAdminAccountOrdersTable() {
    const tbody = document.getElementById('adm-acct-orders-tbody');
    if (!tbody || !acctOverview) return;
    const orders = acctOverview.orders || [];
    const options = [
      { key: 'pending', label: 'En attente' },
      { key: 'paid', label: 'Paiement confirmé' },
      { key: 'processing', label: 'En préparation' },
      { key: 'shipped', label: 'Expédiée / En livraison' },
      { key: 'delivered', label: 'Livrée' },
      { key: 'cancelled', label: 'Annulée' }
    ];
    tbody.innerHTML = orders.length ? orders.slice(0, 25).map(o => `
      <tr>
        <td style="font-size:11px"><strong>#${escHtml(o.id)}</strong><div style="color:var(--muted)">${new Date(o.date).toLocaleDateString('fr-FR')}</div></td>
        <td>${escHtml(o.name)}<div style="font-size:10px;color:var(--muted)">${escHtml(o.phone)}</div></td>
        <td style="color:var(--gold)">${Number(o.total || 0).toLocaleString('fr-FR')} FCFA</td>
        <td>
          <select class="admin-input" style="padding:5px 8px;font-size:11px;min-width:155px" onchange="window.adminSyncOrderStatus('${escHtml(o.id)}', this.value)">
            ${options.map(opt => `<option value="${opt.key}" ${o.statusKey === opt.key ? 'selected' : ''}>${escHtml(opt.label)}</option>`).join('')}
          </select>
        </td>
      </tr>
    `).join('') : '<tr><td colspan="4" style="text-align:center;color:var(--muted);padding:16px">Aucune commande</td></tr>';
  }

  async function adminSyncOrderStatus(orderId, statusKey) {
    const existing = (acctOverview?.orders || []).find(o => o.id === orderId);
    const expectedVersion = existing && Number.isFinite(Number(existing.statusVersion))
      ? Number(existing.statusVersion)
      : undefined;
    try {
      await adminJson(`/api/admin/orders/${encodeURIComponent(orderId)}/status`, 'PATCH', {
        status: statusKey,
        ...(expectedVersion ? { expectedVersion } : {})
      });
      postRealtimeSync('account_update', 'upsert');
      toastMsg('Statut commande synchronisé avec Mon Compte', '🚀');
      await loadAdminAccountSection();
    } catch (err) {
      if (err.conflict) {
        showConflictOrRemoteBanner('admin-account-admin', 'adm-acct-conflict-banner', {
          title: 'Conflit de statut commande (HTTP 409)',
          message: err.message,
          reloadFn: () => loadAdminAccountSection()
        });
      }
      toastMsg(err.message || 'Mise à jour statut impossible', '❌');
      await loadAdminAccountSection().catch(() => {});
    }
  }

  async function saveAdminAccountConfig(opts = {}) {
    const forceOverwrite = Boolean(opts && opts.forceOverwrite);
    try {
      const val = id => document.getElementById(id)?.value?.trim() || '';
      const chk = id => Boolean(document.getElementById(id)?.checked);
      const acctRes = await adminJson('/api/admin/account/config', 'PUT', {
        ...(forceOverwrite || !loadedAcctVersion ? {} : { expectedVersion: loadedAcctVersion }),
        bannerImageUrl: val('adm-acct-banner-url'),
        eyebrowFR: val('adm-acct-eyebrow-fr'),
        eyebrowEN: val('adm-acct-eyebrow-en'),
        bannerTitleFR: val('adm-acct-title-fr'),
        bannerTitleEN: val('adm-acct-title-en'),
        bannerSubtitleFR: val('adm-acct-sub-fr'),
        bannerSubtitleEN: val('adm-acct-sub-en'),
        noticeActive: chk('adm-acct-notice-active'),
        noticeFR: val('adm-acct-notice-fr'),
        noticeEN: val('adm-acct-notice-en'),
        welcomeBonusInfoFR: val('adm-acct-welcome-fr'),
        welcomeBonusInfoEN: val('adm-acct-welcome-en'),
        showDashboard: chk('adm-acct-show-dash'),
        showOrders: chk('adm-acct-show-orders'),
        showFavorites: chk('adm-acct-show-favs'),
        showReferrals: chk('adm-acct-show-ref'),
        showReviews: chk('adm-acct-show-rev')
      });
      if (acctRes?.version) loadedAcctVersion = acctRes.version;

      const refRes = await adminJson('/api/admin/referrals/config', 'PUT', {
        ...(forceOverwrite || !loadedRefVersion ? {} : { expectedVersion: loadedRefVersion }),
        ptsParrain: Number(document.getElementById('adm-acct-pts-parrain')?.value || 500),
        ptsFilleul: Number(document.getElementById('adm-acct-pts-filleul')?.value || 200),
        valPts: Number(document.getElementById('adm-acct-val-pts')?.value || 2000)
      });
      if (refRes?.version) loadedRefVersion = refRes.version;

      clearNoticeBanner('adm-acct-conflict-banner');
      postRealtimeSync('account_update', 'config');
      toastMsg('Paramètres Mon Compte enregistrés et synchronisés', '✅');
      await loadAdminAccountSection();
    } catch (err) {
      if (err.conflict) {
        showConflictOrRemoteBanner('admin-account-admin', 'adm-acct-conflict-banner', {
          title: 'Conflit de modification détecté (HTTP 409)',
          message: err.message,
          reloadFn: () => loadAdminAccountSection(),
          forceFn: () => saveAdminAccountConfig({ forceOverwrite: true })
        });
      }
      toastMsg(err.message || 'Enregistrement impossible', '❌');
    }
  }

  /* ════════════════════════════════════════════════════════════════
     2. JEU CONCOURS ADMIN
     ════════════════════════════════════════════════════════════════ */

  async function loadAdminConcoursSection() {
    bindRealtimeAdminSync();
    const kpiEl = document.getElementById('adm-conc-kpis');
    if (!window.__emilAdminToken) {
      if (kpiEl) kpiEl.innerHTML = '<div style="color:var(--muted);font-size:12px">Connexion admin requise.</div>';
      return;
    }
    const reqSeq = ++concLoadSeq;
    try {
      const nextOverview = await adminJson('/api/admin/concours/overview');
      if (reqSeq !== concLoadSeq) return;
      concOverview = nextOverview;
      loadedConcVersion = Number(concOverview.version || concOverview.config?.version || 1);
      clearNoticeBanner('adm-conc-conflict-banner');

      const { config, stats, campaignStatus } = concOverview;

      const statusLabels = {
        open: 'Ouvert',
        upcoming: 'Programmé',
        closed: 'Clôturé',
        results_published: 'Résultats publiés',
        draft: 'Brouillon'
      };
      if (kpiEl) {
        kpiEl.innerHTML = `
          <div class="promo-kpi-card"><div class="promo-kpi-label">Statut</div><div class="promo-kpi-val" style="font-size:17px">${escHtml(statusLabels[campaignStatus] || campaignStatus)}</div><div class="promo-kpi-sub">${config.published ? 'Publié' : 'Brouillon'} · ${config.active ? 'Ouvert' : 'Suspendu'}</div></div>
          <div class="promo-kpi-card"><div class="promo-kpi-label">Participants</div><div class="promo-kpi-val">${Number(stats.totalParticipants || 0)}</div><div class="promo-kpi-sub">${Number(stats.qualifiedParticipants || 0)} éligible(s)</div></div>
          <div class="promo-kpi-card"><div class="promo-kpi-label">Lots visibles</div><div class="promo-kpi-val">${Number(stats.visibleLots || 0)}</div><div class="promo-kpi-sub">Sur ${(concOverview.lots || []).length} total</div></div>
          <div class="promo-kpi-card"><div class="promo-kpi-label">Lauréats</div><div class="promo-kpi-val">${Number(stats.winnersCount || 0)}</div><div class="promo-kpi-sub">${config.resultsPublished ? 'Résultats publiés' : 'Non publiés'}</div></div>
        `;
      }

      const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v ?? ''; };
      const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };

      setChk('adm-conc-active', config.active);
      setChk('adm-conc-published', config.published);
      setChk('adm-conc-results-published', config.resultsPublished);
      setChk('adm-conc-require-quiz', config.requireQuiz);
      setChk('adm-conc-require-share', config.requireShare);
      setChk('adm-conc-allow-dup', config.allowDuplicateEntries);
      setVal('adm-conc-max-entries', config.maxEntriesPerPerson ?? 1);
      setVal('adm-conc-pass-score', config.passScore ?? 1);
      setVal('adm-conc-hero-url', config.heroImageUrl || '');
      setVal('adm-conc-start', (config.startDate || '').slice(0, 16));
      setVal('adm-conc-end', (config.endDate || '').slice(0, 16));
      setVal('adm-conc-results-date', (config.resultsDate || '').slice(0, 16));
      setVal('adm-conc-eyebrow-fr', config.eyebrowFR || '');
      setVal('adm-conc-eyebrow-en', config.eyebrowEN || '');
      setVal('adm-conc-title-fr', config.titleFR || '');
      setVal('adm-conc-title-en', config.titleEN || '');
      setVal('adm-conc-desc-fr', config.descriptionFR || '');
      setVal('adm-conc-desc-en', config.descriptionEN || '');
      setVal('adm-conc-rules-fr', config.rulesSummaryFR || '');
      setVal('adm-conc-rules-en', config.rulesSummaryEN || '');
      setVal('adm-conc-elig-fr', config.eligibilityFR || '');
      setVal('adm-conc-elig-en', config.eligibilityEN || '');
      setVal('adm-conc-selection-fr', config.selectionMethodFR || '');
      setVal('adm-conc-selection-en', config.selectionMethodEN || '');
      setVal('adm-conc-results-ann-fr', config.resultsAnnouncementFR || '');
      setVal('adm-conc-results-ann-en', config.resultsAnnouncementEN || '');
      setVal('adm-conc-success-fr', config.successMsgFR || '');
      setVal('adm-conc-success-en', config.successMsgEN || '');
      setVal('adm-conc-closed-fr', config.closedMsgFR || '');
      setVal('adm-conc-closed-en', config.closedMsgEN || '');

      renderAdminConcoursLots();
      renderAdminConcoursQuiz();
      renderAdminConcoursParticipants();
      renderAdminConcoursWinners();
    } catch (err) {
      if (kpiEl) kpiEl.innerHTML = `<div style="color:var(--danger)">${escHtml(err.message)}</div>`;
    }
  }

  function handleConcoursMutationError(err, retryForceFn) {
    if (err.conflict) {
      showConflictOrRemoteBanner('admin-concours-admin', 'adm-conc-conflict-banner', {
        title: 'Conflit d’édition Jeu Concours (HTTP 409)',
        message: err.message,
        reloadFn: () => loadAdminConcoursSection(),
        forceFn: retryForceFn
      });
    }
    toastMsg(err.message || 'Erreur sauvegarde concours', '❌');
  }

  async function saveAdminConcoursConfig(opts = {}) {
    const forceOverwrite = Boolean(opts && opts.forceOverwrite);
    try {
      const val = id => document.getElementById(id)?.value?.trim() || '';
      const chk = id => Boolean(document.getElementById(id)?.checked);
      const res = await adminJson('/api/admin/concours/config', 'PUT', {
        ...(forceOverwrite || !loadedConcVersion ? {} : { expectedVersion: loadedConcVersion }),
        active: chk('adm-conc-active'),
        published: chk('adm-conc-published'),
        resultsPublished: chk('adm-conc-results-published'),
        requireQuiz: chk('adm-conc-require-quiz'),
        requireShare: chk('adm-conc-require-share'),
        allowDuplicateEntries: chk('adm-conc-allow-dup'),
        maxEntriesPerPerson: Number(document.getElementById('adm-conc-max-entries')?.value || 1),
        passScore: Number(document.getElementById('adm-conc-pass-score')?.value || 1),
        heroImageUrl: val('adm-conc-hero-url'),
        startDate: val('adm-conc-start'),
        endDate: val('adm-conc-end'),
        resultsDate: val('adm-conc-results-date'),
        eyebrowFR: val('adm-conc-eyebrow-fr'),
        eyebrowEN: val('adm-conc-eyebrow-en'),
        titleFR: val('adm-conc-title-fr'),
        titleEN: val('adm-conc-title-en'),
        descriptionFR: val('adm-conc-desc-fr'),
        descriptionEN: val('adm-conc-desc-en'),
        rulesSummaryFR: val('adm-conc-rules-fr'),
        rulesSummaryEN: val('adm-conc-rules-en'),
        eligibilityFR: val('adm-conc-elig-fr'),
        eligibilityEN: val('adm-conc-elig-en'),
        selectionMethodFR: val('adm-conc-selection-fr'),
        selectionMethodEN: val('adm-conc-selection-en'),
        resultsAnnouncementFR: val('adm-conc-results-ann-fr'),
        resultsAnnouncementEN: val('adm-conc-results-ann-en'),
        successMsgFR: val('adm-conc-success-fr'),
        successMsgEN: val('adm-conc-success-en'),
        closedMsgFR: val('adm-conc-closed-fr'),
        closedMsgEN: val('adm-conc-closed-en')
      });
      if (res?.version) loadedConcVersion = res.version;
      clearNoticeBanner('adm-conc-conflict-banner');
      postRealtimeSync('concours_update', 'config');
      toastMsg('Campagne Jeu Concours enregistrée et synchronisée', '✅');
      await loadAdminConcoursSection();
    } catch (err) {
      handleConcoursMutationError(err, () => saveAdminConcoursConfig({ forceOverwrite: true }));
    }
  }

  function renderAdminConcoursLots() {
    const el = document.getElementById('adm-conc-lots-list');
    if (!el || !concOverview) return;
    const lots = concOverview.lots || [];
    el.innerHTML = lots.length ? lots.map((lot, idx) => `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:12px;background:var(--dark-3);border:1px solid rgba(201,168,76,.14);border-radius:6px;margin-bottom:8px;flex-wrap:wrap">
        <div style="display:flex;align-items:center;gap:10px;min-width:200px;flex:1">
          ${lot.img ? `<img src="${escHtml(lot.img)}" alt="" style="width:44px;height:44px;object-fit:cover;border-radius:4px">` : '<div style="width:44px;height:44px;background:var(--dark-2);display:flex;align-items:center;justify-content:center;color:var(--gold);font-size:10px">LOT</div>'}
          <div>
            <strong>${escHtml(lot.nameFR)}</strong> ${lot.visible === false ? '<span class="badge badge-danger">Masqué</span>' : '<span class="badge badge-gold">Visible</span>'}
            <div style="font-size:11px;color:var(--muted)">${escHtml(lot.valueText || '—')} · ${escHtml(lot.rank)}</div>
          </div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <button type="button" class="admin-btn admin-btn-ghost admin-btn-sm" onclick="window.adminMoveConcoursLot(${idx},-1)" ${idx === 0 ? 'disabled' : ''}>↑</button>
          <button type="button" class="admin-btn admin-btn-ghost admin-btn-sm" onclick="window.adminMoveConcoursLot(${idx},1)" ${idx === lots.length - 1 ? 'disabled' : ''}>↓</button>
          <button type="button" class="admin-btn admin-btn-ghost admin-btn-sm" onclick="window.adminToggleLotVisibility(${idx})">${lot.visible === false ? 'Afficher' : 'Masquer'}</button>
          <button type="button" class="admin-btn admin-btn-danger admin-btn-sm" onclick="window.adminDeleteConcoursLot(${idx})">Suppr.</button>
        </div>
      </div>
    `).join('') : '<div style="color:var(--muted);font-size:12px">Aucun lot configuré.</div>';
  }

  async function saveConcoursLotsArray(lots, successMsg, opts = {}) {
    const forceOverwrite = Boolean(opts && opts.forceOverwrite);
    try {
      const res = await adminJson('/api/admin/concours/lots', 'PUT', {
        lots,
        ...(forceOverwrite || !loadedConcVersion ? {} : { expectedVersion: loadedConcVersion })
      });
      if (res?.version) loadedConcVersion = res.version;
      clearNoticeBanner('adm-conc-conflict-banner');
      postRealtimeSync('concours_update', 'lots');
      if (successMsg) toastMsg(successMsg, '🎁');
      await loadAdminConcoursSection();
      return true;
    } catch (err) {
      handleConcoursMutationError(err, () => saveConcoursLotsArray(lots, successMsg, { forceOverwrite: true }));
      return false;
    }
  }

  async function adminAddConcoursLot() {
    if (!concOverview) return;
    const nameFR = document.getElementById('adm-lot-name-fr')?.value?.trim();
    if (!nameFR) { toastMsg('Nom du lot requis', '⚠️'); return; }
    const condFR = document.getElementById('adm-lot-cond-fr')?.value?.trim() || '';
    const lots = [...(concOverview.lots || []), {
      nameFR,
      nameEN: document.getElementById('adm-lot-name-en')?.value?.trim() || nameFR,
      descFR: document.getElementById('adm-lot-desc-fr')?.value?.trim() || '',
      descEN: document.getElementById('adm-lot-desc-en')?.value?.trim() || '',
      valueText: document.getElementById('adm-lot-value')?.value?.trim() || '',
      conditionFR: condFR,
      conditionEN: document.getElementById('adm-lot-cond-en')?.value?.trim() || condFR,
      img: document.getElementById('adm-lot-img-url')?.value?.trim() || '',
      rank: document.getElementById('adm-lot-rank')?.value || 'first',
      visible: true
    }];
    const ok = await saveConcoursLotsArray(lots, 'Lot ajouté');
    if (ok) {
      ['adm-lot-name-fr','adm-lot-name-en','adm-lot-desc-fr','adm-lot-desc-en','adm-lot-value','adm-lot-cond-fr','adm-lot-cond-en','adm-lot-img-url'].forEach(id => {
        const el = document.getElementById(id); if (el) el.value = '';
      });
    }
  }

  async function adminMoveConcoursLot(idx, dir) {
    if (!concOverview) return;
    const lots = [...(concOverview.lots || [])];
    const target = idx + dir;
    if (target < 0 || target >= lots.length) return;
    [lots[idx], lots[target]] = [lots[target], lots[idx]];
    await saveConcoursLotsArray(lots, '');
  }

  async function adminToggleLotVisibility(idx) {
    if (!concOverview) return;
    const lots = [...(concOverview.lots || [])];
    if (!lots[idx]) return;
    lots[idx] = { ...lots[idx], visible: lots[idx].visible === false };
    await saveConcoursLotsArray(lots, '');
  }

  async function adminDeleteConcoursLot(idx) {
    if (!concOverview) return;
    const lots = (concOverview.lots || []).filter((_, i) => i !== idx);
    await saveConcoursLotsArray(lots, 'Lot supprimé');
  }

  function renderAdminConcoursQuiz() {
    const el = document.getElementById('adm-conc-quiz-list');
    if (!el || !concOverview) return;
    const quiz = concOverview.quiz || [];
    el.innerHTML = quiz.length ? quiz.map((q, idx) => `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 12px;background:var(--dark-3);border:1px solid rgba(201,168,76,.12);border-radius:6px;margin-bottom:8px">
        <div>
          <strong>Q${idx + 1}. ${escHtml(q.questionFR)}</strong>
          <div style="font-size:11px;color:var(--muted)">Réponses : ${(q.answersFR || []).map((a, i) => i === q.correct ? `<span style="color:#4ADE80">${escHtml(a)}</span>` : escHtml(a)).join(' · ')}</div>
        </div>
        <button type="button" class="admin-btn admin-btn-danger admin-btn-sm" onclick="window.adminDeleteConcoursQuiz(${idx})">Suppr.</button>
      </div>
    `).join('') : '<div style="color:var(--muted);font-size:12px">Aucune question configurée.</div>';
  }

  async function saveConcoursQuizArray(quiz, successMsg, opts = {}) {
    const forceOverwrite = Boolean(opts && opts.forceOverwrite);
    try {
      const res = await adminJson('/api/admin/concours/quiz', 'PUT', {
        quiz,
        ...(forceOverwrite || !loadedConcVersion ? {} : { expectedVersion: loadedConcVersion })
      });
      if (res?.version) loadedConcVersion = res.version;
      clearNoticeBanner('adm-conc-conflict-banner');
      postRealtimeSync('concours_update', 'quiz');
      if (successMsg) toastMsg(successMsg, '✅');
      await loadAdminConcoursSection();
      return true;
    } catch (err) {
      handleConcoursMutationError(err, () => saveConcoursQuizArray(quiz, successMsg, { forceOverwrite: true }));
      return false;
    }
  }

  async function adminAddConcoursQuiz() {
    if (!concOverview) return;
    const questionFR = document.getElementById('adm-quiz-q-fr')?.value?.trim();
    const answersRaw = document.getElementById('adm-quiz-answers')?.value?.trim() || '';
    const answersEnRaw = document.getElementById('adm-quiz-answers-en')?.value?.trim() || '';
    const answersFR = answersRaw.split('|').map(s => s.trim()).filter(Boolean);
    const answersEnParsed = answersEnRaw ? answersEnRaw.split('|').map(s => s.trim()).filter(Boolean) : [];
    const answersEN = answersEnParsed.length === answersFR.length ? answersEnParsed : answersFR;
    const correctIdx = Math.max(0, Number(document.getElementById('adm-quiz-correct')?.value || 1) - 1);
    if (!questionFR || answersFR.length < 2 || correctIdx >= answersFR.length) {
      toastMsg('Question et au moins 2 réponses séparées par | requises.', '⚠️');
      return;
    }
    const quiz = [...(concOverview.quiz || []), {
      questionFR,
      questionEN: document.getElementById('adm-quiz-q-en')?.value?.trim() || questionFR,
      answersFR,
      answersEN,
      correct: correctIdx
    }];
    const ok = await saveConcoursQuizArray(quiz, 'Question ajoutée');
    if (ok) {
      ['adm-quiz-q-fr','adm-quiz-q-en','adm-quiz-answers','adm-quiz-answers-en'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
    }
  }

  async function adminDeleteConcoursQuiz(idx) {
    if (!concOverview) return;
    const quiz = (concOverview.quiz || []).filter((_, i) => i !== idx);
    await saveConcoursQuizArray(quiz, '');
  }

  function renderAdminConcoursParticipants() {
    const tbody = document.getElementById('adm-conc-parts-tbody');
    if (!tbody || !concOverview) return;
    const q = (document.getElementById('adm-conc-part-search')?.value || '').trim().toLowerCase();
    const filter = document.getElementById('adm-conc-part-filter')?.value || 'all';
    const list = (concOverview.participants || []).filter(p => {
      if (filter === 'qualified' && !p.qualified) return false;
      if (filter === 'unqualified' && p.qualified) return false;
      if (!q) return true;
      return (p.name || '').toLowerCase().includes(q) || (p.phone || '').toLowerCase().includes(q) || (p.city || '').toLowerCase().includes(q);
    });
    tbody.innerHTML = list.length ? list.map(p => `
      <tr>
        <td><strong>${escHtml(p.name)}</strong><div style="font-size:10px;color:var(--muted)">${escHtml(p.id)}</div></td>
        <td>${escHtml(p.phone)}<div style="font-size:10px;color:var(--muted)">${escHtml(p.email || '—')}</div></td>
        <td>${escHtml(p.city)}</td>
        <td>${Number(p.score || 0)}/${Number(p.totalQuestions || 0)} · <span class="badge ${p.qualified ? 'badge-gold' : 'badge-muted'}">${p.qualified ? 'Éligible' : 'Inscrit'}</span></td>
        <td style="font-size:10px;color:var(--muted)">${p.createdAt ? new Date(p.createdAt).toLocaleString('fr-FR') : '—'}</td>
        <td><button type="button" class="admin-btn admin-btn-danger admin-btn-sm" onclick="window.adminDeleteConcoursParticipant('${escHtml(p.id)}')">Suppr.</button></td>
      </tr>
    `).join('') : '<tr><td colspan="6" style="text-align:center;color:var(--muted);padding:16px">Aucun participant trouvé</td></tr>';
  }

  async function adminDeleteConcoursParticipant(id, opts = {}) {
    const forceOverwrite = Boolean(opts && opts.forceOverwrite);
    try {
      const qs = (!forceOverwrite && loadedConcVersion)
        ? `?expectedVersion=${encodeURIComponent(String(loadedConcVersion))}`
        : '';
      const res = await adminJson(`/api/admin/concours/participants/${encodeURIComponent(id)}${qs}`, 'DELETE');
      if (res?.version) loadedConcVersion = res.version;
      postRealtimeSync('concours_update', 'participant_delete');
      toastMsg('Participant retiré', '🗑');
      await loadAdminConcoursSection();
    } catch (err) {
      handleConcoursMutationError(err, () => adminDeleteConcoursParticipant(id, { forceOverwrite: true }));
    }
  }

  async function adminExportConcoursCsv() {
    if (!window.__emilAdminToken) return;
    try {
      const res = await fetch(apiUrl('/api/admin/concours/participants/export'), {
        headers: adminHeaders(),
        cache: 'no-store'
      });
      if (!res.ok) throw new Error('Export impossible');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'concours-participants-lempreinte-demil.csv';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toastMsg('Export CSV téléchargé', '📥');
    } catch (err) { toastMsg(err.message, '❌'); }
  }

  function renderAdminConcoursWinners() {
    const el = document.getElementById('adm-conc-winners-list');
    if (!el || !concOverview) return;
    const winners = concOverview.winners || [];
    el.innerHTML = winners.length ? winners.map(w => `
      <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 12px;background:var(--dark-3);border:1px solid rgba(201,168,76,.22);border-radius:6px;margin-bottom:6px">
        <div><strong>${escHtml(w.displayName)}</strong> (${escHtml(w.city)}) — <span style="color:var(--gold)">${escHtml(w.prizeNameFR || w.prizeName)}</span></div>
        <span style="font-size:10px;color:var(--muted)">${escHtml(w.rank)}</span>
      </div>
    `).join('') : '<div style="color:var(--muted);font-size:12px">Aucun lauréat désigné pour le moment.</div>';
  }

  async function adminDrawWinners(publishResults, opts = {}) {
    const forceOverwrite = Boolean(opts && opts.forceOverwrite);
    try {
      const res = await adminJson('/api/admin/concours/winners', 'PUT', {
        ...(forceOverwrite || !loadedConcVersion ? {} : { expectedVersion: loadedConcVersion }),
        action: 'draw',
        count: Math.max(1, (concOverview?.lots || []).filter(l => l.visible !== false).length || 1),
        publishResults: Boolean(publishResults)
      });
      if (res?.version) loadedConcVersion = res.version;
      postRealtimeSync('concours_update', 'winners');
      toastMsg(publishResults ? 'Tirage effectué et résultats publiés' : 'Tirage au sort effectué', '🏆');
      await loadAdminConcoursSection();
    } catch (err) {
      handleConcoursMutationError(err, () => adminDrawWinners(publishResults, { forceOverwrite: true }));
    }
  }

  async function adminTogglePublishResults(publish, opts = {}) {
    const forceOverwrite = Boolean(opts && opts.forceOverwrite);
    try {
      const res = await adminJson('/api/admin/concours/winners', 'PUT', {
        ...(forceOverwrite || !loadedConcVersion ? {} : { expectedVersion: loadedConcVersion }),
        resultsPublished: Boolean(publish)
      });
      if (res?.version) loadedConcVersion = res.version;
      postRealtimeSync('concours_update', 'winners');
      toastMsg(publish ? 'Résultats publiés sur /concours.html' : 'Résultats masqués', '✅');
      await loadAdminConcoursSection();
    } catch (err) {
      handleConcoursMutationError(err, () => adminTogglePublishResults(publish, { forceOverwrite: true }));
    }
  }

  function openAdminLivePreview(pageUrl, title) {
    const modal = document.getElementById('adm-live-preview-modal');
    const frame = document.getElementById('adm-live-preview-frame');
    const titleEl = document.getElementById('adm-live-preview-title');
    if (!modal || !frame) return;
    if (titleEl) titleEl.textContent = title || pageUrl;
    frame.src = `${pageUrl}${pageUrl.includes('?') ? '&' : '?'}preview=${Date.now()}`;
    modal.style.display = 'flex';
  }

  function closeAdminLivePreview() {
    const modal = document.getElementById('adm-live-preview-modal');
    const frame = document.getElementById('adm-live-preview-frame');
    if (modal) modal.style.display = 'none';
    if (frame) frame.src = 'about:blank';
  }

  window.loadAdminAccountSection = loadAdminAccountSection;
  window.renderAdminCustomersTable = renderAdminCustomersTable;
  window.saveAdminAccountConfig = saveAdminAccountConfig;
  window.adminSyncOrderStatus = adminSyncOrderStatus;
  window.loadAdminConcoursSection = loadAdminConcoursSection;
  window.saveAdminConcoursConfig = saveAdminConcoursConfig;
  window.adminAddConcoursLot = adminAddConcoursLot;
  window.adminMoveConcoursLot = adminMoveConcoursLot;
  window.adminToggleLotVisibility = adminToggleLotVisibility;
  window.adminDeleteConcoursLot = adminDeleteConcoursLot;
  window.adminAddConcoursQuiz = adminAddConcoursQuiz;
  window.adminDeleteConcoursQuiz = adminDeleteConcoursQuiz;
  window.renderAdminConcoursParticipants = renderAdminConcoursParticipants;
  window.adminDeleteConcoursParticipant = adminDeleteConcoursParticipant;
  window.adminExportConcoursCsv = adminExportConcoursCsv;
  window.adminDrawWinners = adminDrawWinners;
  window.adminTogglePublishResults = adminTogglePublishResults;
  window.uploadAdminAsset = uploadAdminAsset;
  window.openAdminLivePreview = openAdminLivePreview;
  window.closeAdminLivePreview = closeAdminLivePreview;
})();
