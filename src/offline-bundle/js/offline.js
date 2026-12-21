/* Téléchargements hors ligne : téléchargement par morceaux (reprise automatique), file d'attente, boutons.
 * Les films sont découpés en morceaux de 8 Mo stockés dans IndexedDB (offline-db.js) puis servis par le service worker. */
(() => {
  'use strict';

  const DB = window.OfflineDB;
  const base = document.querySelector('meta[name="base-url"]')?.content ?? '';
  // Application de bureau Moviz (Windows / Mac) : téléchargement natif (connexions parallèles directes vers le serveur vidéo,
  // fichier chiffré sur le disque, lecture locale). Ce script ne garde alors que l'interface : boutons et suivi global.
  const NATIVE = window.movizDesktop?.offline || null;
  const supported = NATIVE ? true : Boolean(DB && window.indexedDB && 'serviceWorker' in navigator && window.isSecureContext && window.AbortController && window.Blob);
  const store = NATIVE
    ? { get: (id) => NATIVE.get(id), list: () => NATIVE.list() }
    : { get: (id) => DB.getItem(id), list: () => DB.listItems() };
  const SHELL_CACHE = 'moviz-shell-v1'; // même nom que dans sw.js
  const EXT_MIME = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska' };
  const PARALLEL = 2;
  const PARALLEL_PROXY = 3;
  const PROXY_CHUNK = 2 * 1024 * 1024;
  const STALL_MS = 30000; // aucune donnée reçue pendant ce délai : la requête est relancée
  const PROBE_MS = 25000;
  const RETRIES = 5;

  const queue = [];
  let active = null; // { id, controller, stop, removed }
  let wakeLock = null;

  const emit = (id) => document.dispatchEvent(new CustomEvent('offline:change', { detail: { id } }));
  const isAbort = (e) => Boolean(e) && e.name === 'AbortError';
  const lockName = (id) => `moviz-offline-${id}`;

  function problem(message, flags = {}) {
    return Object.assign(new Error(message), flags);
  }

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('Annulé', 'AbortError')); }, { once: true });
    });
  }

  function format(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 Mo';
    const gb = bytes / 1024 ** 3;
    return gb >= 1 ? `${gb.toFixed(gb >= 10 ? 0 : 1).replace('.', ',')} Go` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} Mo`;
  }

  function toast(message, type = '') {
    const root = document.getElementById('toasts');
    if (!root) return;
    const node = document.createElement('div');
    node.className = `toast${type ? ' toast--' + type : ''}`;
    node.textContent = message;
    root.append(node);
    setTimeout(() => node.remove(), 4500);
  }

  function friendly(error) {
    if (error?.name === 'QuotaExceededError') return "Espace de stockage plein : supprimez d'autres téléchargements.";
    return error?.message || 'Téléchargement interrompu.';
  }


  // --- Maintien de l'écran allumé -------------------------------------------------------------------------------
  async function keepAwake(on) {
    try {
      if (on && !wakeLock) {
        wakeLock = await navigator.wakeLock?.request('screen');
        wakeLock?.addEventListener('release', () => { wakeLock = null; });
      } else if (!on && wakeLock) {
        await wakeLock.release();
        wakeLock = null;
      }
    } catch { /* facultatif */ }
  }
  document.addEventListener('visibilitychange', () => { if (active && document.visibilityState === 'visible') keepAwake(true); });

  // --- Interface hors ligne mise en cache pour fonctionner sans réseau -----------------------------------------
  async function prepareShell() {
    if (!window.caches) return;
    try {
      const cache = await caches.open(SHELL_CACHE);
      const page = await fetch(`${base}/offline`, { cache: 'no-cache' });
      if (!page.ok) return;
      const html = await page.clone().text();
      await cache.put(`${base}/offline`, page);
      const assets = [...html.matchAll(/(?:href|src)="([^"]+)"/g)].map((m) => m[1]).filter((u) => u.startsWith(`${base}/assets/`));
      assets.push(`${base}/assets/fonts/inter.woff2`);
      await Promise.all(assets.map(async (u) => {
        const res = await fetch(u).catch(() => null);
        if (res && res.ok) await cache.put(u, res);
      }));
    } catch { /* sera retenté à la prochaine visite */ }
  }

  // --- Téléchargement ----------------------------------------------------------------------------------------
  async function probe(src, signal) {
    let res;
    const attempt = new AbortController();
    const relay = () => attempt.abort();
    signal?.addEventListener('abort', relay, { once: true });
    const timer = setTimeout(() => attempt.abort(), PROBE_MS);
    try {
      // credentials : le cookie de session vidéo doit suivre la redirection vers le serveur vidéo (lien lié à la session)
      res = await fetch(src, { headers: { Range: 'bytes=0-0' }, cache: 'no-store', credentials: 'include', signal: attempt.signal });
    } catch (e) {
      if (signal?.aborted) throw e;
      if (attempt.signal.aborted) throw problem('Le serveur de la vidéo ne répond pas. Réessayez dans un instant.', { fatal: true });
      throw problem(navigator.onLine
        ? 'Cette vidéo ne peut pas être téléchargée (accès refusé par son serveur).'
        : 'Connexion indisponible.', { fatal: navigator.onLine, blocked: navigator.onLine });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', relay);
    }
    let reason = '';
    if ((res.headers.get('Content-Type') || '').includes('json')) {
      reason = (await res.clone().json().catch(() => null))?.error || '';
    }
    res.body?.cancel().catch(() => {});
    if (res.status !== 206) {
      throw problem(reason || (res.status === 200
        ? 'Le serveur de cette vidéo ne permet pas le téléchargement par morceaux.'
        : `Téléchargement impossible (erreur ${res.status}).`), { fatal: true, blocked: res.status === 200 });
    }
    const total = /\/(\d+)$/.exec(res.headers.get('Content-Range') || '');
    if (!total || Number(total[1]) < 1) throw problem('Taille de la vidéo inconnue.', { fatal: true });
    const type = (res.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
    const ext = (new URL(src, location.href).pathname.split('.').pop() || '').toLowerCase();
    return {
      size: Number(total[1]),
      mime: type.startsWith('video/') ? type : (EXT_MIME[ext] || 'video/mp4'),
      etag: res.headers.get('ETag') || '',
      modified: res.headers.get('Last-Modified') || '',
    };
  }

  async function ensureSpace(needed) {
    const estimate = await navigator.storage?.estimate?.().catch(() => null);
    if (!estimate || !estimate.quota) return;
    const free = estimate.quota - (estimate.usage || 0);
    if (free < needed + 64 * 1024 ** 2) {
      throw problem(`Espace insuffisant sur cet appareil (${format(Math.max(0, free))} libres, ${format(needed)} nécessaires).`, { fatal: true });
    }
  }

  async function waitOnline(id, signal) {
    if (navigator.onLine) return;
    await DB.updateItem(id, { status: 'waiting' });
    emit(id);
    await new Promise((resolve, reject) => {
      const onOnline = () => { signal.removeEventListener('abort', onAbort); resolve(); };
      const onAbort = () => { window.removeEventListener('online', onOnline); reject(new DOMException('Annulé', 'AbortError')); };
      window.addEventListener('online', onOnline, { once: true });
      signal.addEventListener('abort', onAbort, { once: true });
    });
    await DB.updateItem(id, { status: 'downloading' });
  }

  /** Octets reçus du morceau en cours : alimente la progression en direct (sans écriture en base). */
  function reportBytes(job, index, got) {
    job.partial[index] = got;
    job.live = Object.values(job.partial).reduce((n, v) => n + v, 0);
    const now = performance.now();
    if (now - job.lastEmit > 400) {
      job.lastEmit = now;
      emit(job.id);
    }
  }

  /** Avancement en % : morceaux enregistrés + octets du morceau en cours. */
  function percent(item) {
    if (!item || !item.size) return 0;
    if (item.status === 'done') return 100;
    if (NATIVE) return Math.min(99, Math.floor(Number(item.percent) || 0));
    const inFlight = active?.id === item.id ? active.live : 0;
    return Math.min(99, Math.floor(((Math.min(item.size, (item.done || 0) * item.chunkSize) + inFlight) / item.size) * 100));
  }

  async function fetchChunk(item, index, signal, onProgress) {
    const start = index * item.chunkSize;
    const end = Math.min(item.size - 1, start + item.chunkSize - 1);
    const expected = end - start + 1;
    for (let attempt = 0; ; attempt++) {
      // Chaque tentative a son propre délai d'inactivité : une requête qui ne reçoit plus rien est relancée au lieu de bloquer.
      const attemptCtl = new AbortController();
      const relay = () => attemptCtl.abort();
      signal.addEventListener('abort', relay, { once: true });
      let stalled = false;
      let timer;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => { stalled = true; attemptCtl.abort(); }, STALL_MS);
      };
      try {
        onProgress(0);
        await waitOnline(item.id, signal);
        arm();
        const res = await fetch(item.fetchUrl || item.src, { headers: { Range: `bytes=${start}-${end}` }, cache: 'no-store', credentials: 'include', signal: attemptCtl.signal });
        if (res.status === 401) throw problem('Session expirée : reconnectez-vous au site pour continuer.', { fatal: true });
        if (res.status === 403 || res.status === 404 || res.status === 416) {
          throw problem(`Vidéo inaccessible (erreur ${res.status}).`, { fatal: true });
        }
        if (res.status === 200) throw problem('Le fichier a changé sur le serveur : relancez le téléchargement.', { fatal: true, reset: true });
        if (res.status !== 206) {
          const detail = (res.headers.get('Content-Type') || '').includes('json') ? (await res.json().catch(() => null))?.error : '';
          throw new Error(detail || `erreur ${res.status}`);
        }
        let blob;
        const reader = res.body?.getReader?.();
        if (reader) {
          // Lecture progressive : la progression avance en continu, pas seulement par morceau.
          const parts = [];
          let got = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            arm();
            parts.push(value);
            got += value.length;
            onProgress(got);
          }
          blob = new Blob(parts);
        } else {
          blob = await res.blob();
        }
        if (blob.size !== expected) throw new Error('morceau incomplet');
        return blob;
      } catch (e) {
        if (signal.aborted) throw e; // pause ou suppression demandée
        const reason = stalled ? `aucune donnée reçue depuis ${STALL_MS / 1000} s` : (e.name === 'TypeError' ? 'connexion interrompue' : e.message);
        if (e.fatal || attempt >= RETRIES) throw stalled || e.name === 'TypeError' ? problem(`Téléchargement interrompu : ${reason}.`) : e;
        await DB.updateItem(item.id, { note: `Nouvelle tentative ${attempt + 1}/${RETRIES} : ${reason}` }).catch(() => {});
        emit(item.id);
        await sleep(Math.min(16000, 1000 * 2 ** attempt), signal);
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', relay);
      }
    }
  }

  /** Affiche du film, enregistrée pour l'affichage hors ligne (facultative, 10 s maximum, jamais bloquante). */
  function fetchPoster(item) {
    if (item.poster || !item.posterUrl) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    fetch(item.posterUrl, { signal: controller.signal })
      .then((res) => (res.ok ? res.blob() : null))
      .then((blob) => (blob ? DB.updateItem(item.id, { poster: blob }) : null))
      .then(() => emit(item.id))
      .catch(() => {})
      .finally(() => clearTimeout(timer));
  }

  async function execute(job, startItem) {
    const { id } = startItem;
    const { signal } = job.controller;
    let item = startItem;

    await DB.updateItem(id, { status: 'downloading', note: 'Connexion au serveur de la vidéo…', error: '' });
    emit(id);
    // Accès direct d'abord ; si le serveur de la vidéo l'interdit au navigateur (pas de CORS), le site relaie les morceaux.
    let fetchUrl = item.via === 'proxy' && item.proxy ? item.proxy : item.src;
    let info;
    try {
      info = await probe(fetchUrl, signal);
    } catch (e) {
      if (!e.blocked || !item.proxy || fetchUrl === item.proxy) throw e;
      fetchUrl = item.proxy;
      info = await probe(fetchUrl, signal);
    }
    const via = fetchUrl === item.src ? 'direct' : 'proxy';
    if (item.size && (item.size !== info.size || (item.etag && info.etag && item.etag !== info.etag))) {
      await DB.deleteItem(id); // le fichier du serveur a changé : on repart de zéro
      item = { ...item, size: 0, done: 0, chunkSize: 0 };
      await DB.putItem(item);
    }
    const have = new Set(await DB.chunkIndexes(id));
    // Morceaux plus petits via le relais du site : chaque requête reste courte (limites de temps de l'hébergeur).
    const chunkSize = have.size > 0 && item.chunkSize ? item.chunkSize : (via === 'proxy' ? PROXY_CHUNK : DB.CHUNK);
    const chunks = Math.ceil(info.size / chunkSize);
    await ensureSpace(info.size - Math.min(info.size, have.size * chunkSize));

    item = await DB.updateItem(id, { ...info, via, fetchUrl, chunkSize, chunks, done: have.size, status: 'downloading', error: '', note: 'Téléchargement du premier morceau…' });
    if (!item) return; // supprimé entre-temps
    emit(id);
    fetchPoster(item); // en arrière-plan : une affiche lente ne doit jamais bloquer le film

    const todo = [];
    for (let i = 0; i < chunks; i++) if (!have.has(i)) todo.push(i);
    let next = 0;
    let done = have.size;
    let failure = null;
    const worker = async () => {
      try {
        while (!job.stop) {
          const k = next++;
          if (k >= todo.length) return;
          const index = todo[k];
          const blob = await fetchChunk(item, index, signal, (got) => reportBytes(job, index, got));
          await DB.putChunk(id, index, blob);
          delete job.partial[index];
          done++;
          const saved = await DB.updateItem(id, { done, status: 'downloading', note: '' });
          if (!saved) { job.stop = true; job.removed = true; job.controller.abort(); return; }
          emit(id);
        }
      } catch (e) {
        failure ??= e;
        job.controller.abort();
      }
    };
    await Promise.all(Array.from({ length: Math.min(via === 'proxy' ? PARALLEL_PROXY : PARALLEL, todo.length) }, worker));

    if (failure && !isAbort(failure)) throw failure;
    if (job.stop || isAbort(failure)) throw new DOMException('Annulé', 'AbortError');

    if ((await DB.chunkIndexes(id)).length < chunks) throw problem('Téléchargement incomplet, réessayez.');
    await DB.updateItem(id, { status: 'done', done: chunks, completedAt: Date.now(), error: '' });
  }

  async function withLock(id, fn) {
    if (!navigator.locks?.request) return fn();
    return navigator.locks.request(lockName(id), { ifAvailable: true }, (lock) => (
      lock ? fn() : Promise.reject(problem('Déjà en cours dans un autre onglet.', { busy: true }))
    ));
  }

  async function runJob(id) {
    const item = await DB.getItem(id);
    if (!item || item.status === 'done') return;
    const job = { id, controller: new AbortController(), stop: false, removed: false, partial: {}, live: 0, lastEmit: 0 };
    active = job;
    keepAwake(true);
    try {
      await withLock(id, () => execute(job, item));
      const finished = await DB.getItem(id);
      if (finished?.status === 'done') toast(`« ${finished.title} » est disponible hors ligne.`);
    } catch (e) {
      if (e.busy) { toast('Ce téléchargement est déjà en cours dans un autre onglet : fermez-le pour le relancer ici.', 'error'); return; }
      if (!job.removed) {
        if (e.reset) await DB.deleteItem(id).then(() => DB.putItem({ ...item, size: 0, done: 0, chunkSize: 0, status: 'error', error: e.message }));
        else if (isAbort(e) || job.stop) await DB.updateItem(id, { status: 'paused' });
        else {
          await DB.updateItem(id, { status: 'error', error: friendly(e) });
          toast(`« ${item.title} » : ${friendly(e)}`, 'error');
        }
      }
    } finally {
      if (job.removed) await DB.deleteItem(id).catch(() => {});
      active = null;
      if (!queue.length) keepAwake(false);
      emit(id);
      pump();
    }
  }

  function pump() {
    if (active || !queue.length) return;
    runJob(queue.shift());
  }

  async function enqueue(id) {
    if (active?.id === id || queue.includes(id)) return;
    await DB.updateItem(id, { status: 'queued', error: '' });
    queue.push(id);
    emit(id);
    pump();
  }

  // --- API publique ---------------------------------------------------------------------------------------------
  async function start(spec) {
    if (NATIVE) return NATIVE.start(spec);
    if (!supported) throw new Error("Les téléchargements ne sont pas pris en charge sur cet appareil.");
    const existing = await DB.getItem(spec.id);
    if (existing?.status === 'done') return;
    if (!existing) {
      await DB.putItem({
        id: spec.id, titleId: spec.titleId, episodeId: spec.episodeId, slug: spec.slug, title: spec.title,
        subtitle: spec.subtitle, src: spec.src, proxy: spec.proxy || '', order: spec.order || 0, posterUrl: spec.poster, size: 0, done: 0, chunks: 0, chunkSize: 0,
        position: 0, status: 'queued', error: '', createdAt: Date.now(), updatedAt: Date.now(),
      });
      navigator.storage?.persist?.().catch(() => {});
      prepareShell();
    }
    await enqueue(spec.id);
  }

  async function pause(id) {
    if (NATIVE) return NATIVE.pause(id);
    const index = queue.indexOf(id);
    if (index >= 0) queue.splice(index, 1);
    if (active?.id === id) {
      active.stop = true;
      active.controller.abort();
      return;
    }
    await DB.updateItem(id, { status: 'paused' });
    emit(id);
  }

  async function remove(id) {
    if (NATIVE) return NATIVE.remove(id);
    const index = queue.indexOf(id);
    if (index >= 0) queue.splice(index, 1);
    if (active?.id === id) {
      active.stop = true;
      active.removed = true;
      active.controller.abort();
      return;
    }
    await DB.deleteItem(id);
    emit(id);
  }

  /** Reprend les téléchargements interrompus (page fermée, coupure) sans toucher à ceux mis en pause par l'utilisateur. */
  async function recover() {
    const items = await DB.listItems();
    const held = navigator.locks?.query ? new Set((await navigator.locks.query()).held.map((l) => l.name)) : null;
    for (const it of items) {
      const running = ['downloading', 'waiting', 'queued'].includes(it.status);
      if (!running || active?.id === it.id || queue.includes(it.id) || held?.has(lockName(it.id))) continue;
      await enqueue(it.id);
    }
    if (items.length) {
      const key = 'moviz-offline-shell';
      if (!sessionStorage.getItem(key)) { sessionStorage.setItem(key, '1'); prepareShell(); }
    }
  }

  // --- Boutons « Télécharger » ----------------------------------------------------------------------------------------
  function labelFor(item) {
    const pct = percent(item);
    switch (item?.status) {
      case 'queued': return ["En file d'attente", 0];
      case 'downloading': return [`Téléchargement ${pct} %`, pct];
      case 'waiting': return ['En attente du réseau', pct];
      case 'paused': return [`Reprendre (${pct} %)`, pct];
      case 'error': return ['Réessayer', 0];
      case 'done': return ['Disponible hors ligne', 100];
      default: return ['Télécharger', 0];
    }
  }

  async function paint(button) {
    const item = await store.get(button.dataset.offlineId).catch(() => null);
    const [label, pct] = labelFor(item);
    button.dataset.state = item ? item.status : 'none';
    button.title = item?.status === 'error' ? item.error : (item?.note || '');
    button.style.setProperty('--offline-pct', `${pct}%`);
    const text = button.querySelector('[data-offline-label]');
    if (text && text.textContent !== label) text.textContent = label;
  }

  function paintAll(id) {
    document.querySelectorAll('[data-offline-id]').forEach((button) => {
      if (!supported) { button.hidden = true; return; }
      button.hidden = false;
      if (!id || button.dataset.offlineId === id) paint(button);
    });
  }

  document.addEventListener('offline:change', (e) => paintAll(e.detail?.id));
  // Les boutons ajoutés par la navigation sans rechargement sont initialisés ; les changements de texte ne relancent rien.
  new MutationObserver((mutations) => {
    const added = mutations.some((m) => [...m.addedNodes].some((n) => n.nodeType === 1 && (n.matches?.('[data-offline-id]') || n.querySelector?.('[data-offline-id]'))));
    if (added) paintAll();
  }).observe(document.documentElement, { childList: true, subtree: true });

  document.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-offline-id]');
    if (!button || !supported) return;
    event.preventDefault();
    const id = button.dataset.offlineId;
    const item = await store.get(id).catch(() => null);
    try {
      if (item?.status === 'done') {
        if (confirm(`Supprimer le téléchargement de « ${item.title} » ?`)) await remove(id);
      } else if (['downloading', 'waiting', 'queued'].includes(item?.status)) {
        await pause(id);
      } else {
        await start({
          id, src: new URL(button.dataset.offlineSrc, location.href).href, title: button.dataset.offlineTitle,
          subtitle: button.dataset.offlineSubtitle || '', poster: button.dataset.offlinePoster || '', slug: button.dataset.offlineSlug || '',
          titleId: Number(button.dataset.offlineTitleId) || 0, episodeId: Number(button.dataset.offlineEpisodeId) || 0,
          order: Number(button.dataset.offlineOrder) || 0,
          proxy: button.dataset.offlineProxy ? new URL(button.dataset.offlineProxy, location.href).href : '',
        });
      }
    } catch (e) {
      toast(friendly(e), 'error');
    }
  });

  // --- Suivi global : affiché sur toutes les pages du site pendant un téléchargement ------------------------------------
  let tracker = null;
  async function renderTracker() {
    if (!supported || document.body.classList.contains('offline-page')) return;
    const running = (await store.list().catch(() => [])).filter((it) => ['downloading', 'waiting', 'queued'].includes(it.status));
    if (!running.length) { if (tracker) tracker.hidden = true; return; }
    if (!tracker) {
      tracker = document.createElement('div');
      tracker.className = 'offline-tracker';
      tracker.setAttribute('role', 'status');
      const info = document.createElement('a');
      info.className = 'offline-tracker__info';
      info.href = `${base}/offline`;
      info.dataset.offlineLink = '';
      info.append(document.createElement('strong'), document.createElement('span'));
      const pauseBtn = document.createElement('button');
      pauseBtn.type = 'button';
      pauseBtn.className = 'offline-tracker__pause';
      pauseBtn.textContent = 'Pause';
      pauseBtn.addEventListener('click', () => { if (tracker.dataset.id) pause(tracker.dataset.id); });
      tracker.append(info, pauseBtn, document.createElement('i'));
      document.body.append(tracker);
    }
    const current = running.find((it) => it.status !== 'queued') || running[0];
    const pct = percent(current);
    const more = running.length > 1 ? ` · +${running.length - 1} en attente` : '';
    tracker.dataset.id = current.id;
    tracker.hidden = false;
    tracker.querySelector('strong').textContent = current.subtitle ? `${current.title} — ${current.subtitle}` : current.title;
    tracker.querySelector('span').textContent = (current.status === 'waiting' ? 'En attente du réseau' : current.status === 'queued' ? "En file d'attente" : (current.note || `Téléchargement ${pct} %`)) + more;
    tracker.style.setProperty('--offline-pct', `${pct}%`);
  }
  document.addEventListener('offline:change', () => renderTracker());

  window.MovizOffline = {
    supported, format, start, pause, remove, percent,
    native: Boolean(NATIVE),
    list: () => store.list(),
    get: (id) => store.get(id),
    chunkIndexes: (id) => (NATIVE ? Promise.resolve([]) : DB.chunkIndexes(id)),
    estimate: () => (NATIVE ? NATIVE.estimate() : navigator.storage?.estimate?.().catch(() => null)),
    prepareShell: NATIVE ? () => {} : prepareShell,
  };

  if (NATIVE) {
    // Le téléchargement tourne dans l'application (il continue d'une page à l'autre et reprend au prochain lancement)
    NATIVE.onChange((id) => emit(id));
    paintAll();
    renderTracker();
  } else if (supported) {
    paintAll();
    recover().then(renderTracker).catch(() => {});
  } else {
    paintAll();
  }
})();
