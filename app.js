(() => {
  'use strict';

  const CFG = window.AP_PONCHI_CONFIG || {};
  const STORAGE_KEY_STATE = 'ap_ponchi_memo_state_v1';
  const STORAGE_KEY_TOKEN = 'ap_ponchi_access_key_v1';
  const STORAGE_KEY_QUEUE = 'ap_ponchi_pending_queue_v1';

  let appState = {
    statusMap: {},
    updatedAtMap: {},
    variantMap: {},
    version: 0,
    lastSyncAt: ''
  };

  let accessKey = '';
  let pendingQueue = [];
  let isSyncing = false;
  let flushTimer = null;

  let ui = {
    mode: 'gallery',
    statusFilter: 'all',
    chapterFilter: 'all',
    searchQuery: '',
    revealAll: false,
    flashDeck: [],
    flashIndex: 0,
    flashRevealed: false,
    lightboxCardId: null,
    lightboxImgIdx: 0,
    lightboxZoomed: false,
    lightboxRotated: false
  };

  let toastTimer = null;

  // ---- Storage & Access Key ----
  function loadLocalStorage() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_STATE);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.statusMap === 'object') appState.statusMap = parsed.statusMap;
        if (parsed && typeof parsed.updatedAtMap === 'object') appState.updatedAtMap = parsed.updatedAtMap;
        if (parsed && typeof parsed.variantMap === 'object') appState.variantMap = parsed.variantMap;
        if (parsed && parsed.version) appState.version = Number(parsed.version) || 0;
        if (parsed && parsed.lastSyncAt) appState.lastSyncAt = String(parsed.lastSyncAt);
      }
    } catch (_) {}

    try {
      const qRaw = localStorage.getItem(STORAGE_KEY_QUEUE);
      if (qRaw) {
        const parsedQ = JSON.parse(qRaw);
        if (Array.isArray(parsedQ)) pendingQueue = parsedQ;
      }
    } catch (_) {}

    try {
      const params = new URLSearchParams(window.location.search);
      const urlKey = (params.get('key') || '').trim();
      if (urlKey) {
        accessKey = urlKey;
        localStorage.setItem(STORAGE_KEY_TOKEN, urlKey);
        params.delete('key');
        const nextSearch = params.toString();
        const cleanUrl = window.location.pathname + (nextSearch ? '?' + nextSearch : '') + window.location.hash;
        if (window.history && window.history.replaceState) {
          window.history.replaceState({}, document.title, cleanUrl);
        }
      } else {
        accessKey = (localStorage.getItem(STORAGE_KEY_TOKEN) || '').trim();
      }
    } catch (_) {}
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY_STATE, JSON.stringify(appState));
    } catch (_) {}
  }

  function saveQueue() {
    try {
      localStorage.setItem(STORAGE_KEY_QUEUE, JSON.stringify(pendingQueue));
    } catch (_) {}
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 1800);
  }

  // ---- GAS Cloud Sync ----
  function setSyncVisual(status, label) {
    const pill = document.getElementById('syncPillBtn');
    const lbl = document.getElementById('syncLabel');
    if (!pill || !lbl) return;
    pill.className = 'sync-pill ' + status;
    lbl.textContent = label;
    updateSyncModalMeta();
  }

  function updateSyncModalMeta() {
    const el = document.getElementById('syncModalMeta');
    if (!el) return;
    if (!accessKey) {
      el.textContent = '未接続（ローカル保存のみ・キーを入力すると複数端末で同期されます）';
      return;
    }
    const qNote = pendingQueue.length > 0 ? ` ／ 未送信 ${pendingQueue.length}件` : '';
    const last = appState.lastSyncAt ? `最終同期: ${appState.lastSyncAt}` : '同期待機中';
    el.textContent = `接続中 (v${appState.version}) ｜ ${last}${qNote}`;
  }

  function mergeServerPonchi(server) {
    if (!server || typeof server !== 'object') return;
    const sStatus = server.statusMap || {};
    const sUpdated = server.updatedAtMap || {};
    const sVariant = server.variantMap || {};

    const allCardIds = new Set([
      ...Object.keys(appState.statusMap),
      ...Object.keys(appState.updatedAtMap),
      ...Object.keys(sStatus),
      ...Object.keys(sUpdated)
    ]);

    allCardIds.forEach((cid) => {
      const localTs = Number(appState.updatedAtMap[cid]) || 0;
      const serverTs = Number(sUpdated[cid]) || 0;
      if (serverTs >= localTs && serverTs > 0) {
        if (sStatus[cid] === 'mastered' || sStatus[cid] === 'review') {
          appState.statusMap[cid] = sStatus[cid];
        } else {
          delete appState.statusMap[cid];
        }
        appState.updatedAtMap[cid] = serverTs;
      }
    });

    Object.keys(sVariant).forEach((cid) => {
      if (appState.variantMap[cid] === undefined) {
        appState.variantMap[cid] = Number(sVariant[cid]) || 0;
      }
    });

    appState.version = Math.max(Number(appState.version) || 0, Number(server.version) || 0);
    if (server.updatedAt) appState.lastSyncAt = String(server.updatedAt);
    saveState();
  }

  function enqueueOp(kind, cardId, value, ts) {
    if (!accessKey || !CFG.gasApiUrl) return;
    pendingQueue = pendingQueue.filter((op) => !(op.kind === kind && op.cardId === cardId));
    pendingQueue.push({ kind, cardId, value, ts });
    saveQueue();
    scheduleFlush();
  }

  function scheduleFlush() {
    clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
      flushQueueToGas(false);
    }, 650);
  }

  async function pullFromGas(silent = true) {
    if (!accessKey || !CFG.gasApiUrl) {
      setSyncVisual('local', 'ローカル');
      return false;
    }
    if (!navigator.onLine) {
      setSyncVisual('offline', pendingQueue.length ? `未送信${pendingQueue.length}` : 'オフライン');
      return false;
    }
    if (isSyncing) return false;
    isSyncing = true;
    setSyncVisual('syncing', '同期中');

    try {
      if (pendingQueue.length > 0) {
        isSyncing = false;
        return await flushQueueToGas(!silent);
      }

      const url = `${CFG.gasApiUrl}?action=ponchi_api&key=${encodeURIComponent(accessKey)}&_t=${Date.now()}`;
      const resp = await fetch(url, { method: 'GET', cache: 'no-store' });
      const json = await resp.json();
      if (json.status === 'ok' && json.ponchi) {
        mergeServerPonchi(json.ponchi);
        updateCounts();
        renderCurrentOnly();
        setSyncVisual('synced', '同期済');
        if (!silent) showToast('✅ クラウドと同期しました');
        return true;
      }
      if (json.code === 'UNAUTHORIZED') {
        setSyncVisual('error', 'キー不一致');
        if (!silent) showToast('⚠️ アクセスキーが一致しません');
        return false;
      }
      throw new Error(json.message || 'sync error');
    } catch (_) {
      setSyncVisual('offline', 'オフライン');
      if (!silent) showToast('オフラインのためローカル保存を継続します');
      return false;
    } finally {
      isSyncing = false;
    }
  }

  async function flushQueueToGas(notify = false) {
    if (!accessKey || !CFG.gasApiUrl) {
      setSyncVisual('local', 'ローカル');
      return false;
    }
    if (!navigator.onLine) {
      setSyncVisual('offline', pendingQueue.length ? `未送信${pendingQueue.length}` : 'オフライン');
      return false;
    }
    if (isSyncing) return false;

    const batch = pendingQueue.slice();
    if (batch.length === 0) {
      return await pullFromGas(!notify);
    }

    isSyncing = true;
    setSyncVisual('syncing', '同期中');

    try {
      const resp = await fetch(CFG.gasApiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({
          type: 'ponchi_sync',
          key: accessKey,
          ops: batch
        })
      });
      const json = await resp.json();
      if (json.status === 'ok' && json.ponchi) {
        const sentSet = new Set(batch.map((o) => `${o.kind}:${o.cardId}:${o.ts}`));
        pendingQueue = pendingQueue.filter((o) => !sentSet.has(`${o.kind}:${o.cardId}:${o.ts}`));
        saveQueue();
        mergeServerPonchi(json.ponchi);
        updateCounts();
        renderCurrentOnly();
        setSyncVisual('synced', pendingQueue.length ? `未送信${pendingQueue.length}` : '同期済');
        if (notify) showToast('✅ クラウド同期完了');
        if (pendingQueue.length > 0) scheduleFlush();
        return true;
      }
      if (json.code === 'UNAUTHORIZED') {
        setSyncVisual('error', 'キー不一致');
        showToast('⚠️ アクセスキーが正しくありません');
        return false;
      }
      throw new Error(json.message || 'post sync error');
    } catch (_) {
      setSyncVisual('offline', `未送信${pendingQueue.length}`);
      return false;
    } finally {
      isSyncing = false;
    }
  }

  // ---- Countdown & Card State ----
  function updateExamCountdown() {
    const el = document.getElementById('examCountdownSub');
    if (!el) return;
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const examA = new Date(2027, 1, 6);
    const examB = new Date(2027, 2, 3);
    const dA = Math.max(0, Math.ceil((examA - today) / 86400000));
    const dB = Math.max(0, Math.ceil((examB - today) / 86400000));
    el.textContent = `Aあと${dA}日・Bあと${dB}日`;
  }

  function getCardStatus(cardId) {
    return appState.statusMap[cardId] || 'unseen';
  }

  function setCardStatus(cardId, nextStatus, allowToggleOff = true) {
    const current = getCardStatus(cardId);
    const ts = Date.now();
    let finalVal = nextStatus;

    if (allowToggleOff && current === nextStatus) {
      delete appState.statusMap[cardId];
      finalVal = '';
      showToast('チェックを解除しました');
    } else {
      appState.statusMap[cardId] = nextStatus;
      showToast(nextStatus === 'mastered' ? '✅ 定着済みにしました！' : '🚩 要復習にマークしました');
    }
    appState.updatedAtMap[cardId] = ts;
    saveState();
    updateCounts();
    enqueueOp('status', cardId, finalVal, ts);
  }

  function getCardVariantIndex(card) {
    const saved = appState.variantMap[card.id] || 0;
    return saved < card.images.length ? saved : 0;
  }

  function setCardVariantIndex(cardId, idx) {
    const ts = Date.now();
    appState.variantMap[cardId] = idx;
    saveState();
    enqueueOp('variant', cardId, idx, ts);
  }

  function getFilteredCards() {
    const q = ui.searchQuery.trim().toLowerCase();
    return PONCHI_CARDS.filter((card) => {
      const st = getCardStatus(card.id);
      if (ui.statusFilter !== 'all' && st !== ui.statusFilter) return false;
      if (ui.chapterFilter !== 'all' && card.chapter !== ui.chapterFilter) return false;
      if (q) {
        const haystack = [
          card.section,
          card.title,
          card.subtitle,
          ...(card.keywords || []),
          ...card.qaList.flatMap((qa) => [qa.q, qa.a]),
          card.points.feature,
          card.points.issue,
          card.points.solution
        ].join(' ').toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }

  function updateCounts() {
    let review = 0;
    let mastered = 0;
    let unseen = 0;
    PONCHI_CARDS.forEach((c) => {
      const st = getCardStatus(c.id);
      if (st === 'review') review++;
      else if (st === 'mastered') mastered++;
      else unseen++;
    });

    const total = PONCHI_CARDS.length;
    const setTxt = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.textContent = String(v);
    };
    setTxt('cntAll', total);
    setTxt('cntReview', review);
    setTxt('cntUnseen', unseen);
    setTxt('cntMastered', mastered);
    setTxt('masteredPill', `${mastered}/${total}`);
  }

  function updateFilterIndicators() {
    const hasSearch = ui.searchQuery.trim().length > 0;
    const dot = document.getElementById('filterActiveDot');
    if (dot) dot.style.display = (hasSearch || ui.revealAll) ? 'block' : 'none';

    const banner = document.getElementById('activeFilterNotice');
    const bannerTxt = document.getElementById('activeFilterText');
    if (banner && bannerTxt) {
      if (hasSearch) {
        bannerTxt.textContent = `🔍 検索中：「${ui.searchQuery.trim()}」`;
        banner.style.display = 'flex';
      } else {
        banner.style.display = 'none';
      }
    }
  }

  function renderChapterPills() {
    const row = document.getElementById('chapterFilterRow');
    if (!row) return;
    // クイックバーでは 'all' を省き、タップで章絞り込みON/OFFできるようにする
    row.innerHTML = PONCHI_CHAPTERS.filter((ch) => ch.id !== 'all').map((ch) => {
      const active = ui.chapterFilter === ch.id ? 'active' : '';
      return `<button type="button" class="pill-btn ${active}" data-chapter="${escapeHtml(ch.id)}">${escapeHtml(ch.label)}</button>`;
    }).join('');
  }

  function buildCardImageBlock(card, opts = {}) {
    const vIdx = getCardVariantIndex(card);
    const activeImg = card.images[vIdx];
    const variantHtml = card.images.length > 1
      ? `<div class="variant-bar">${card.images.map((im, i) => `
          <button type="button" class="variant-btn ${i === vIdx ? 'active' : ''}" data-action="variant" data-card="${escapeHtml(card.id)}" data-idx="${i}">
            ${escapeHtml(im.label)}
          </button>`).join('')}</div>`
      : '';

    const maskPct = Number(card.answerMaskPct) || 0;
    const maskHtml = (opts.maskAnswer && maskPct > 0)
      ? `<button type="button" class="img-answer-mask" style="height:${maskPct}%" data-action="peek-mask">🟥 下部の解答エリアをマスク中（タップで覗く）</button>`
      : '';

    return `
      <div class="img-frame" data-action="lightbox" data-card="${escapeHtml(card.id)}">
        <img src="${escapeHtml(activeImg.src)}" alt="${escapeHtml(card.title)}" loading="lazy">
        <span class="img-zoom-hint">🔍 拡大・横向き</span>
        ${maskHtml}
      </div>
      ${variantHtml}
    `;
  }

  function renderGallery() {
    const grid = document.getElementById('cardsGrid');
    const empty = document.getElementById('galleryEmpty');
    if (!grid || !empty) return;

    updateFilterIndicators();
    const list = getFilteredCards();
    if (list.length === 0) {
      grid.innerHTML = '';
      empty.style.display = 'block';
      return;
    }
    empty.style.display = 'none';

    grid.innerHTML = list.map((card) => {
      const st = getCardStatus(card.id);
      const tMeta = PONCHI_TYPE_META[card.ponchiType] || { label: '', cls: '' };
      const statusBadge = st === 'review'
        ? '<span class="badge badge-status-review">🚩 要復習</span>'
        : st === 'mastered'
          ? '<span class="badge badge-status-mastered">✅ 定着</span>'
          : '';
      const hdBadge = card.isHd ? '<span class="badge badge-hd">HD</span>' : '';

      const qaHtml = card.qaList.map((qa) => `
        <div class="qa-item">
          <div class="qa-q">${escapeHtml(qa.q)}</div>
          <button type="button" class="qa-answer-box ${ui.revealAll ? 'revealed' : ''}" data-action="toggle-qa">
            <span class="ans-mask">🟥 タップして記述解答を表示</span>
            <span class="ans-text">${escapeHtml(qa.a)}</span>
          </button>
        </div>
      `).join('');

      return `
        <article class="ponchi-card ${st === 'review' ? 'is-review' : st === 'mastered' ? 'is-mastered' : ''}">
          <div class="card-head">
            <div class="card-badges">
              <div class="badge-group">
                <span class="badge badge-sec">${escapeHtml(card.section)}</span>
                <span class="badge ${tMeta.cls}">${escapeHtml(tMeta.label)}</span>
                ${hdBadge}
              </div>
              ${statusBadge}
            </div>
            <h2 class="card-title">${escapeHtml(card.title)}</h2>
            <p class="card-subtitle">${escapeHtml(card.subtitle)}</p>
          </div>

          ${buildCardImageBlock(card)}

          <div class="card-body">
            <div class="qa-section-label">🎯 午後・科目B 記述解答の型（赤シート）</div>
            <div class="qa-list">${qaHtml}</div>

            <details class="points-details">
              <summary>⚡ 特徴・課題・解決策（因果セット）を開く</summary>
              <div class="points-body">
                <div class="point-row"><span class="point-tag pt-feature">特徴</span><span>${escapeHtml(card.points.feature)}</span></div>
                <div class="point-row"><span class="point-tag pt-issue">課題</span><span>${escapeHtml(card.points.issue)}</span></div>
                <div class="point-row"><span class="point-tag pt-solution">解決</span><span>${escapeHtml(card.points.solution)}</span></div>
              </div>
            </details>
          </div>

          <div class="card-footer">
            <button type="button" class="btn-status ${st === 'review' ? 'active-review' : ''}" data-action="status" data-card="${escapeHtml(card.id)}" data-status="review">
              🚩 要復習
            </button>
            <button type="button" class="btn-status ${st === 'mastered' ? 'active-mastered' : ''}" data-action="status" data-card="${escapeHtml(card.id)}" data-status="mastered">
              ✅ 定着した
            </button>
          </div>
        </article>
      `;
    }).join('');
  }

  function rebuildFlashDeck(shuffle = false) {
    const cards = getFilteredCards().slice();
    if (shuffle) {
      ui.flashDeck = cards.map((c) => c.id);
      for (let i = ui.flashDeck.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [ui.flashDeck[i], ui.flashDeck[j]] = [ui.flashDeck[j], ui.flashDeck[i]];
      }
    } else {
      // 未定着優先（🚩要復習 → ⬜未チェック → ✅定着）で並び替え
      const rank = { review: 0, unseen: 1, mastered: 2 };
      cards.sort((a, b) => (rank[getCardStatus(a.id)] ?? 1) - (rank[getCardStatus(b.id)] ?? 1));
      ui.flashDeck = cards.map((c) => c.id);
    }
    ui.flashIndex = 0;
    ui.flashRevealed = false;
  }

  function renderFlashDock(card) {
    const dock = document.getElementById('flashDock');
    if (!dock) return;
    if (ui.mode !== 'flash' || !card) {
      dock.classList.remove('visible');
      dock.setAttribute('aria-hidden', 'true');
      dock.innerHTML = '';
      return;
    }

    dock.classList.add('visible');
    dock.setAttribute('aria-hidden', 'false');
    const prevDisabled = ui.flashIndex === 0 ? 'disabled' : '';

    if (!ui.flashRevealed) {
      dock.innerHTML = `
        <div class="flash-dock-inner">
          <button type="button" class="dock-nav-btn" data-flash-action="prev" ${prevDisabled} aria-label="前のカード">←</button>
          <button type="button" class="dock-reveal-btn" data-flash-action="reveal">👀 記述解答＆因果を見る</button>
          <button type="button" class="dock-nav-btn" data-flash-action="next" aria-label="次のカード">→</button>
        </div>
      `;
    } else {
      dock.innerHTML = `
        <div class="flash-dock-inner">
          <button type="button" class="dock-nav-btn" data-flash-action="prev" ${prevDisabled} aria-label="前のカード">←</button>
          <button type="button" class="dock-judge-btn dock-review" data-flash-action="judge" data-card="${escapeHtml(card.id)}" data-status="review">🚩 もう一回</button>
          <button type="button" class="dock-judge-btn dock-mastered" data-flash-action="judge" data-card="${escapeHtml(card.id)}" data-status="mastered">✅ 覚えた</button>
        </div>
      `;
    }
  }

  function renderFlash() {
    const stage = document.getElementById('flashStage');
    const counter = document.getElementById('flashCounter');
    const fill = document.getElementById('flashProgFill');
    if (!stage || !counter || !fill) return;

    const total = ui.flashDeck.length;
    if (total === 0) {
      counter.textContent = '0 / 0';
      fill.style.width = '0%';
      renderFlashDock(null);
      stage.innerHTML = `
        <div class="empty-state">
          <div class="empty-icon">🃏</div>
          <p class="empty-title">この絞り込み条件に該当するカードがありません</p>
          <button type="button" class="btn-primary" id="btnFlashResetFilters">すべてのカードを表示</button>
        </div>
      `;
      return;
    }

    if (ui.flashIndex >= total) {
      counter.textContent = `${total} / ${total} 完了`;
      fill.style.width = '100%';
      renderFlashDock(null);
      const reviewCnt = PONCHI_CARDS.filter((c) => getCardStatus(c.id) === 'review').length;
      const masteredCnt = PONCHI_CARDS.filter((c) => getCardStatus(c.id) === 'mastered').length;
      stage.innerHTML = `
        <div class="flash-complete">
          <div class="flash-complete-icon">🎉</div>
          <h2>1周完了しました！</h2>
          <p>現在の定着：<strong>${masteredCnt} / ${PONCHI_CARDS.length}</strong>枚 ／ 要復習：<strong>${reviewCnt}</strong>枚</p>
          <div class="flash-complete-btns">
            ${reviewCnt > 0 ? '<button type="button" class="btn-primary" data-flash-action="review-only">🚩 要復習だけもう1周</button>' : ''}
            <button type="button" class="btn-outline" data-flash-action="restart">🔄 同じデッキをもう1周</button>
          </div>
        </div>
      `;
      return;
    }

    const cardId = ui.flashDeck[ui.flashIndex];
    const card = PONCHI_CARDS.find((c) => c.id === cardId);
    if (!card) return;

    counter.textContent = `${ui.flashIndex + 1} / ${total}`;
    fill.style.width = `${Math.round(((ui.flashIndex + 1) / total) * 100)}%`;

    const st = getCardStatus(card.id);
    const tMeta = PONCHI_TYPE_META[card.ponchiType] || { label: '', cls: '' };

    const qaHtml = card.qaList.map((qa) => `
      <div class="qa-item">
        <div class="qa-q">${escapeHtml(qa.q)}</div>
        ${ui.flashRevealed ? `<div class="qa-answer-box revealed"><span class="ans-text">${escapeHtml(qa.a)}</span></div>` : ''}
      </div>
    `).join('');

    const pointsBlock = ui.flashRevealed
      ? `
        <div class="points-details">
          <div class="points-body" style="border-top:none;">
            <div class="point-row"><span class="point-tag pt-feature">特徴</span><span>${escapeHtml(card.points.feature)}</span></div>
            <div class="point-row"><span class="point-tag pt-issue">課題</span><span>${escapeHtml(card.points.issue)}</span></div>
            <div class="point-row"><span class="point-tag pt-solution">解決</span><span>${escapeHtml(card.points.solution)}</span></div>
          </div>
        </div>
      `
      : '';

    stage.innerHTML = `
      <div class="flash-card-wrap">
        <article class="ponchi-card ${st === 'review' ? 'is-review' : st === 'mastered' ? 'is-mastered' : ''}">
          <div class="card-head">
            <div class="card-badges">
              <div class="badge-group">
                <span class="badge badge-sec">${escapeHtml(card.section)}</span>
                <span class="badge ${tMeta.cls}">${escapeHtml(tMeta.label)}</span>
              </div>
              ${st === 'review' ? '<span class="badge badge-status-review">🚩 要復習</span>' : st === 'mastered' ? '<span class="badge badge-status-mastered">✅ 定着</span>' : ''}
            </div>
            <h2 class="card-title">${escapeHtml(card.title)}</h2>
          </div>

          ${buildCardImageBlock(card, { maskAnswer: !ui.flashRevealed })}

          <div class="card-body">
            <div class="qa-list">${qaHtml}</div>
            ${pointsBlock}
          </div>
        </article>
        <div class="swipe-hint">← 左右スワイプでカード送り ・ 下の親指ボタンで解答＆判定 →</div>
      </div>
    `;

    renderFlashDock(card);
  }

  function renderCurrentOnly() {
    if (ui.mode === 'gallery') renderGallery();
    else renderFlash();
  }

  // ---- Modals & Sheets ----
  function openFilterSheet() {
    const sheet = document.getElementById('filterSheet');
    const toggleBtn = document.getElementById('btnToggleAllAnswers');
    if (toggleBtn) {
      toggleBtn.style.display = ui.mode === 'gallery' ? '' : 'none';
    }
    if (sheet) {
      sheet.classList.add('open');
      sheet.setAttribute('aria-hidden', 'false');
    }
  }

  function closeFilterSheet() {
    const sheet = document.getElementById('filterSheet');
    if (sheet) {
      sheet.classList.remove('open');
      sheet.setAttribute('aria-hidden', 'true');
    }
  }

  function openSyncModal() {
    const modal = document.getElementById('syncKeyModal');
    const input = document.getElementById('syncKeyInput');
    if (input) input.value = accessKey;
    updateSyncModalMeta();
    if (modal) {
      modal.classList.add('open');
      modal.setAttribute('aria-hidden', 'false');
    }
  }

  function closeSyncModal() {
    const modal = document.getElementById('syncKeyModal');
    if (modal) {
      modal.classList.remove('open');
      modal.setAttribute('aria-hidden', 'true');
    }
  }

  function openLightbox(cardId) {
    const card = PONCHI_CARDS.find((c) => c.id === cardId);
    if (!card) return;
    ui.lightboxCardId = cardId;
    ui.lightboxImgIdx = getCardVariantIndex(card);
    ui.lightboxZoomed = false;
    ui.lightboxRotated = false;
    renderLightbox();
    const modal = document.getElementById('lightboxModal');
    if (modal) {
      modal.classList.add('open');
      modal.setAttribute('aria-hidden', 'false');
    }
    document.body.style.overflow = 'hidden';
  }

  function renderLightbox() {
    const card = PONCHI_CARDS.find((c) => c.id === ui.lightboxCardId);
    if (!card) return;
    const imgObj = card.images[ui.lightboxImgIdx] || card.images[0];
    document.getElementById('lightboxTitle').textContent = `${card.section}｜${card.title}`;
    const imgEl = document.getElementById('lightboxImg');
    imgEl.src = imgObj.src;
    imgEl.alt = card.title;

    const body = document.getElementById('lightboxBody');
    const zoomBtn = document.getElementById('btnLightboxZoom');
    const rotBtn = document.getElementById('btnLightboxRotate');

    body.classList.toggle('zoomed', ui.lightboxZoomed);
    body.classList.toggle('rotated', ui.lightboxRotated);
    zoomBtn.textContent = ui.lightboxZoomed ? '🔍 1.0x' : '🔍 1.8x';
    zoomBtn.classList.toggle('active', ui.lightboxZoomed);
    rotBtn.textContent = ui.lightboxRotated ? '🔄 縦に戻す' : '🔄 横向き';
    rotBtn.classList.toggle('active', ui.lightboxRotated);

    const varWrap = document.getElementById('lightboxVariants');
    if (card.images.length > 1) {
      varWrap.innerHTML = card.images.map((im, i) => `
        <button type="button" class="lb-var-btn ${i === ui.lightboxImgIdx ? 'active' : ''}" data-lb-idx="${i}">
          ${escapeHtml(im.label)}
        </button>
      `).join('');
    } else {
      varWrap.innerHTML = '';
    }
  }

  function closeLightbox() {
    const modal = document.getElementById('lightboxModal');
    if (modal) {
      modal.classList.remove('open');
      modal.setAttribute('aria-hidden', 'true');
    }
    document.body.style.overflow = '';
  }

  function switchMode(nextMode) {
    ui.mode = nextMode;
    document.body.classList.toggle('mode-flash', nextMode === 'flash');
    document.getElementById('btnModeGallery').classList.toggle('active', nextMode === 'gallery');
    document.getElementById('btnModeFlash').classList.toggle('active', nextMode === 'flash');
    document.getElementById('galleryView').classList.toggle('active', nextMode === 'gallery');
    document.getElementById('flashView').classList.toggle('active', nextMode === 'flash');

    if (nextMode === 'flash') {
      rebuildFlashDeck(false);
      renderFlash();
      window.scrollTo({ top: 0, behavior: 'instant' });
    } else {
      renderFlashDock(null);
      renderGallery();
    }
  }

  function refreshCurrentView() {
    if (ui.mode === 'gallery') {
      renderGallery();
    } else {
      rebuildFlashDeck(false);
      renderFlash();
    }
  }

  function resetAllFilters() {
    ui.statusFilter = 'all';
    ui.chapterFilter = 'all';
    ui.searchQuery = '';
    const searchInput = document.getElementById('searchInput');
    if (searchInput) searchInput.value = '';
    document.querySelectorAll('#quickFilterStrip [data-status]').forEach((b) => {
      b.classList.toggle('active', b.dataset.status === 'all');
    });
    renderChapterPills();
    updateFilterIndicators();
    refreshCurrentView();
  }

  function handleFlashAction(act, el) {
    if (act === 'reveal') {
      ui.flashRevealed = true;
      renderFlash();
    } else if (act === 'judge') {
      setCardStatus(el.dataset.card, el.dataset.status, false);
      ui.flashIndex++;
      ui.flashRevealed = false;
      renderFlash();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } else if (act === 'prev' && ui.flashIndex > 0) {
      ui.flashIndex--;
      ui.flashRevealed = false;
      renderFlash();
      window.scrollTo({ top: 0, behavior: 'instant' });
    } else if (act === 'next') {
      ui.flashIndex++;
      ui.flashRevealed = false;
      renderFlash();
      window.scrollTo({ top: 0, behavior: 'instant' });
    } else if (act === 'restart') {
      ui.flashIndex = 0;
      ui.flashRevealed = false;
      renderFlash();
    } else if (act === 'review-only') {
      ui.statusFilter = 'review';
      document.querySelectorAll('#quickFilterStrip [data-status]').forEach((b) => {
        b.classList.toggle('active', b.dataset.status === 'review');
      });
      rebuildFlashDeck(false);
      renderFlash();
    }
  }

  function bindSwipeOnFlashStage() {
    const stage = document.getElementById('flashStage');
    if (!stage) return;
    let startX = 0;
    let startY = 0;

    stage.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
    }, { passive: true });

    stage.addEventListener('touchend', (e) => {
      if (ui.mode !== 'flash' || ui.flashIndex >= ui.flashDeck.length) return;
      if (e.changedTouches.length !== 1) return;
      const dx = e.changedTouches[0].clientX - startX;
      const dy = e.changedTouches[0].clientY - startY;
      // 縦スクロール誤爆を防ぎつつ横スワイプ55px以上でカード送り
      if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.3) {
        if (dx < 0) {
          handleFlashAction('next');
        } else if (ui.flashIndex > 0) {
          handleFlashAction('prev');
        }
      }
    }, { passive: true });
  }

  function bindEvents() {
    // 同期ピル＆モーダル
    document.getElementById('syncPillBtn').addEventListener('click', openSyncModal);
    document.getElementById('btnCloseSyncModal').addEventListener('click', closeSyncModal);
    document.getElementById('syncKeyModal').addEventListener('click', (e) => {
      if (e.target.id === 'syncKeyModal') closeSyncModal();
    });
    document.getElementById('syncKeyForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const val = (document.getElementById('syncKeyInput').value || '').trim();
      if (!val) {
        showToast('アクセスキーを入力してください');
        return;
      }
      accessKey = val;
      try { localStorage.setItem(STORAGE_KEY_TOKEN, val); } catch (_) {}
      Object.keys(appState.statusMap).forEach((cid) => {
        const ts = Number(appState.updatedAtMap[cid]) || Date.now();
        enqueueOp('status', cid, appState.statusMap[cid], ts);
      });
      const ok = await pullFromGas(false);
      if (ok) closeSyncModal();
    });
    document.getElementById('btnManualSyncNow').addEventListener('click', () => pullFromGas(false));
    document.getElementById('btnClearSyncKey').addEventListener('click', () => {
      accessKey = '';
      pendingQueue = [];
      try {
        localStorage.removeItem(STORAGE_KEY_TOKEN);
        localStorage.removeItem(STORAGE_KEY_QUEUE);
      } catch (_) {}
      setSyncVisual('local', 'ローカル');
      closeSyncModal();
      showToast('クラウド同期を解除しました');
    });

    // ボトムナビ切替＆検索シート
    document.getElementById('btnModeGallery').addEventListener('click', () => switchMode('gallery'));
    document.getElementById('btnModeFlash').addEventListener('click', () => switchMode('flash'));
    document.getElementById('btnOpenFilterSheet').addEventListener('click', openFilterSheet);
    document.getElementById('btnCloseFilterSheet').addEventListener('click', closeFilterSheet);
    document.getElementById('filterSheet').addEventListener('click', (e) => {
      if (e.target.id === 'filterSheet') closeFilterSheet();
    });

    // クイック絞り込みバー（状態＆章）
    document.getElementById('quickFilterStrip').addEventListener('click', (e) => {
      const statusBtn = e.target.closest('[data-status]');
      if (statusBtn) {
        ui.statusFilter = statusBtn.dataset.status;
        document.querySelectorAll('#quickFilterStrip [data-status]').forEach((b) => {
          b.classList.toggle('active', b === statusBtn);
        });
        refreshCurrentView();
        return;
      }
      const chBtn = e.target.closest('[data-chapter]');
      if (chBtn) {
        const nextCh = chBtn.dataset.chapter;
        ui.chapterFilter = (ui.chapterFilter === nextCh) ? 'all' : nextCh;
        renderChapterPills();
        refreshCurrentView();
      }
    });

    // 検索＆シート内ボタン
    document.getElementById('searchInput').addEventListener('input', (e) => {
      ui.searchQuery = e.target.value;
      updateFilterIndicators();
      refreshCurrentView();
    });
    document.getElementById('btnToggleAllAnswers').addEventListener('click', (e) => {
      ui.revealAll = !ui.revealAll;
      e.currentTarget.textContent = ui.revealAll ? '🟥 解答を全部隠す' : '🟥 解答を全部開く';
      updateFilterIndicators();
      renderGallery();
      closeFilterSheet();
    });
    document.getElementById('btnSheetReset').addEventListener('click', () => {
      resetAllFilters();
      closeFilterSheet();
      showToast('絞り込みを解除しました');
    });
    document.getElementById('btnClearFilterBanner').addEventListener('click', resetAllFilters);
    document.getElementById('btnResetFilters').addEventListener('click', resetAllFilters);

    // ギャラリー内デリゲーション
    document.getElementById('cardsGrid').addEventListener('click', (e) => {
      const qaBtn = e.target.closest('[data-action="toggle-qa"]');
      if (qaBtn) {
        qaBtn.classList.toggle('revealed');
        return;
      }
      const varBtn = e.target.closest('[data-action="variant"]');
      if (varBtn) {
        setCardVariantIndex(varBtn.dataset.card, Number(varBtn.dataset.idx));
        renderGallery();
        return;
      }
      const lbTrigger = e.target.closest('[data-action="lightbox"]');
      if (lbTrigger) {
        openLightbox(lbTrigger.dataset.card);
        return;
      }
      const stBtn = e.target.closest('[data-action="status"]');
      if (stBtn) {
        setCardStatus(stBtn.dataset.card, stBtn.dataset.status, true);
        renderGallery();
      }
    });

    // フラッシュカードツールバー・ステージ・固定ドック
    document.getElementById('btnFlashShuffle').addEventListener('click', () => {
      rebuildFlashDeck(true);
      renderFlash();
      showToast('🔀 シャッフルしました');
    });
    document.getElementById('btnFlashResetDeck').addEventListener('click', () => {
      ui.flashIndex = 0;
      ui.flashRevealed = false;
      renderFlash();
    });
    document.getElementById('flashStage').addEventListener('click', (e) => {
      if (e.target.closest('#btnFlashResetFilters')) {
        resetAllFilters();
        return;
      }
      const maskBtn = e.target.closest('[data-action="peek-mask"]');
      if (maskBtn) {
        maskBtn.classList.toggle('peek');
        return;
      }
      const varBtn = e.target.closest('[data-action="variant"]');
      if (varBtn) {
        setCardVariantIndex(varBtn.dataset.card, Number(varBtn.dataset.idx));
        renderFlash();
        return;
      }
      const lbTrigger = e.target.closest('[data-action="lightbox"]');
      if (lbTrigger) {
        openLightbox(lbTrigger.dataset.card);
        return;
      }
      const actEl = e.target.closest('[data-flash-action]');
      if (actEl) handleFlashAction(actEl.dataset.flashAction, actEl);
    });
    document.getElementById('flashDock').addEventListener('click', (e) => {
      const actEl = e.target.closest('[data-flash-action]');
      if (actEl) handleFlashAction(actEl.dataset.flashAction, actEl);
    });
    bindSwipeOnFlashStage();

    // ライトボックス（90°回転＆ズーム）
    document.getElementById('btnLightboxClose').addEventListener('click', closeLightbox);
    document.getElementById('btnLightboxZoom').addEventListener('click', () => {
      ui.lightboxZoomed = !ui.lightboxZoomed;
      if (ui.lightboxZoomed) ui.lightboxRotated = false;
      renderLightbox();
    });
    document.getElementById('btnLightboxRotate').addEventListener('click', () => {
      ui.lightboxRotated = !ui.lightboxRotated;
      if (ui.lightboxRotated) ui.lightboxZoomed = false;
      renderLightbox();
    });
    document.getElementById('lightboxVariants').addEventListener('click', (e) => {
      const b = e.target.closest('.lb-var-btn');
      if (!b) return;
      ui.lightboxImgIdx = Number(b.dataset.lbIdx);
      setCardVariantIndex(ui.lightboxCardId, ui.lightboxImgIdx);
      renderLightbox();
      renderCurrentOnly();
    });
    document.getElementById('lightboxBody').addEventListener('click', (e) => {
      if (e.target.id === 'lightboxBody') closeLightbox();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeLightbox();
        closeSyncModal();
        closeFilterSheet();
      }
    });

    // オンライン・画面復帰時の自動同期
    window.addEventListener('online', () => {
      if (accessKey) flushQueueToGas(false);
    });
    window.addEventListener('offline', () => {
      if (accessKey) setSyncVisual('offline', pendingQueue.length ? `未送信${pendingQueue.length}` : 'オフライン');
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && accessKey && navigator.onLine) {
        pullFromGas(true);
      }
    });
  }

  function registerServiceWorker() {
    if ('serviceWorker' in navigator && location.protocol !== 'file:') {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }
  }

  function init() {
    loadLocalStorage();
    if (CFG.apDashboardUrl) {
      const apLink = document.getElementById('linkApDashboard');
      if (apLink) apLink.href = CFG.apDashboardUrl;
    }
    updateExamCountdown();
    updateCounts();
    renderChapterPills();
    updateFilterIndicators();
    bindEvents();
    renderGallery();
    registerServiceWorker();

    if (accessKey) {
      pullFromGas(true);
    } else {
      setSyncVisual('local', 'ローカル');
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
