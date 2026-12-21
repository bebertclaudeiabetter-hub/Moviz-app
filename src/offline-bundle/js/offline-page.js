/* Page « Téléchargements » : liste des films stockés, lecture sans réseau, suppression. */
(() => {
  'use strict';

  const base = document.querySelector('meta[name="base-url"]')?.content ?? '';
  const M = window.MovizOffline;
  const DB = window.OfflineDB;
  const $ = (id) => document.getElementById(id);
  const list = $('off-list');
  const empty = $('off-empty');
  const player = $('off-player');
  const video = $('off-video');
  const clearBtn = $('off-clear');
  const posters = new Map(); // id -> URL d'objet de l'affiche
  let current = null;
  let saveTimer = null;
  // Application de bureau : fichiers chiffrés sur le disque, lus directement par l'application (moviz-media://), sans le site
  const NATIVE = window.movizDesktop?.offline || null;

  if (!NATIVE && 'serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register(`${base}/sw.js`, { scope: `${base}/`, updateViaCache: 'none' }).catch(() => {});
  }

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else node.setAttribute(k, v === true ? '' : v);
    }
    node.append(...children.filter(Boolean));
    return node;
  }

  function toast(message, type = '') {
    const node = el('div', { class: `toast${type ? ' toast--' + type : ''}`, text: message });
    $('toasts').append(node);
    setTimeout(() => node.remove(), 4000);
  }

  // --- État du réseau ----------------------------------------------------------------------------------------
  function renderNet() {
    const online = navigator.onLine;
    $('off-net').textContent = online ? '' : 'Hors ligne';
    $('off-net').classList.toggle('is-off', !online);
    document.querySelectorAll('[data-online-link]').forEach((a) => { a.hidden = !online && a.classList.contains('btn'); });
  }
  window.addEventListener('online', renderNet);
  window.addEventListener('offline', renderNet);

  async function renderStorage(items) {
    const used = items.reduce((n, it) => n + Math.min(it.size || 0, (it.done || 0) * (it.chunkSize || 0)), 0);
    const est = await M.estimate();
    $('off-storage').textContent = items.length
      ? `${M.format(used)} utilisés par vos téléchargements${est?.quota ? ` · ${M.format(Math.max(0, est.quota - (est.usage || 0)))} disponibles sur l'appareil` : ''}.`
      : '';
  }

  // --- Liste -------------------------------------------------------------------------------------------------------
  let allItems = [];
  let pool = [];

  /** Les épisodes d'une même série sont regroupés dans l'ordre ; les séries et films les plus récents d'abord. */
  function byGroup(a, b) {
    if (a.titleId === b.titleId) return (a.order || 0) - (b.order || 0);
    const latest = (it) => Math.max(...pool.filter((x) => x.titleId === it.titleId).map((x) => x.createdAt || 0));
    return latest(b) - latest(a) || a.titleId - b.titleId;
  }

  function posterUrl(item) {
    if (item.posterLocal) return item.posterLocal;
    if (!item.poster) return item.posterUrl || ''; // pas encore enregistrée : affichée depuis le réseau si possible
    if (!posters.has(item.id)) posters.set(item.id, URL.createObjectURL(item.poster));
    return posters.get(item.id);
  }

  function statusText(item) {
    const pct = M.percent(item);
    switch (item.status) {
      case 'done': return `${M.format(item.size)} · disponible hors ligne`;
      case 'downloading': return `Téléchargement ${pct} %${item.note ? ' · ' + item.note : ''}`;
      case 'waiting': return `En attente du réseau (${pct} %)`;
      case 'queued': return item.note || "En file d'attente";
      case 'paused': return `En pause (${pct} %)`;
      default: return item.error || 'Erreur de téléchargement';
    }
  }

  function card(item) {
    const url = posterUrl(item);
    const pct = M.percent(item);
    const actions = [];
    if (item.status === 'done') {
      actions.push(el('button', { class: 'btn btn--light btn--sm', type: 'button', 'data-play': item.id, text: 'Lire' }));
    } else if (['downloading', 'waiting', 'queued'].includes(item.status)) {
      actions.push(el('button', { class: 'btn btn--glass btn--sm', type: 'button', 'data-pause': item.id, text: 'Pause' }));
    } else {
      actions.push(el('button', { class: 'btn btn--light btn--sm', type: 'button', 'data-resume': item.id, text: item.status === 'paused' ? 'Reprendre' : 'Réessayer' }));
    }
    actions.push(el('button', { class: 'btn btn--glass btn--sm', type: 'button', 'data-delete': item.id, text: 'Supprimer' }));
    return el('article', { class: `offline-card is-${item.status}` },
      url ? el('img', { src: url, alt: '', loading: 'lazy' }) : el('span', { class: 'offline-card__ph' }),
      el('div', { class: 'offline-card__body' },
        el('strong', { text: item.title }),
        item.subtitle ? el('span', { class: 'muted small', text: item.subtitle }) : null,
        el('span', { class: 'muted small', text: statusText(item) }),
        item.status !== 'done' ? el('div', { class: 'offline-card__bar' }, el('i', { style: `width:${pct}%` })) : null,
        el('div', { class: 'offline-card__actions' }, ...actions)));
  }

  async function checkIntegrity(items) {
    // Le navigateur peut avoir supprimé des morceaux (manque d'espace) : le film repasse en « pause » pour être complété.
    if (NATIVE) return; // l'application vérifie elle-même ses fichiers
    for (const it of items) {
      if (it.status !== 'done') continue;
      const have = await M.chunkIndexes(it.id).catch(() => []);
      if (have.length < it.chunks) {
        await DB.updateItem(it.id, { status: 'paused', done: have.length });
        it.status = 'paused';
        it.done = have.length;
      }
    }
  }

  async function render() {
    if (!M || !M.supported) {
      $('off-unsupported').hidden = false;
      empty.hidden = true;
      return;
    }
    pool = await M.list();
    const items = [...pool].sort(byGroup);
    await checkIntegrity(items);
    allItems = items;
    for (const [id, url] of posters) {
      if (!items.some((it) => it.id === id)) { URL.revokeObjectURL(url); posters.delete(id); }
    }
    list.replaceChildren(...items.map(card));
    empty.hidden = items.length > 0;
    clearBtn.hidden = items.length === 0;
    renderStorage(items);
  }

  let pending = false;
  function scheduleRender() {
    if (pending) return;
    pending = true;
    setTimeout(() => { pending = false; render().catch(() => {}); }, 400);
  }
  document.addEventListener('offline:change', scheduleRender);

  // --- Lecture -------------------------------------------------------------------------------------------------------
  async function whenControlled() {
    if (navigator.serviceWorker.controller) return true;
    await navigator.serviceWorker.ready.catch(() => {});
    if (navigator.serviceWorker.controller) return true;
    // Première visite : le service worker prend le contrôle de la page après un rechargement.
    if (!sessionStorage.getItem('moviz-offline-reload')) {
      sessionStorage.setItem('moviz-offline-reload', '1');
      location.reload();
    }
    return false;
  }

  async function play(id) {
    const item = await M.get(id);
    if (!item || item.status !== 'done') return;
    if (!NATIVE && !(await whenControlled())) { toast('Préparation de la lecture… réessayez dans un instant.'); return; }
    current = item;
    clearNext();
    $('off-title').textContent = item.subtitle ? `${item.title} — ${item.subtitle}` : item.title;
    $('off-error').hidden = true;
    video.hidden = false;
    player.hidden = false;
    document.body.classList.add('is-playing');
    video.src = NATIVE ? NATIVE.mediaUrl(id) : `${base}/offline-media/${encodeURIComponent(id)}`;
    video.load();
    video.play().catch(() => {});
  }

  function savePosition(final = false) {
    if (!current || !Number.isFinite(video.duration) || video.duration <= 0) return;
    const finished = video.currentTime > video.duration - 20;
    const position = finished && final ? 0 : Math.floor(video.currentTime);
    if (NATIVE) { NATIVE.setPosition(current.id, position, Math.floor(video.duration)).catch(() => {}); return; }
    DB.updateItem(current.id, { position, duration: Math.floor(video.duration) }).catch(() => {});
  }

  video.addEventListener('loadedmetadata', () => {
    const start = Number(current?.position) || 0;
    if (start > 5 && start < video.duration - 20) video.currentTime = start;
  });
  video.addEventListener('timeupdate', () => {
    if (saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = null; savePosition(); }, 5000);
  });
  video.addEventListener('pause', () => savePosition());
  video.addEventListener('ended', () => {
    savePosition(true);
    const next = current?.episodeId
      ? pool.filter((x) => x.titleId === current.titleId && x.status === 'done' && (x.order || 0) > (current.order || 0)).sort((a, b) => a.order - b.order)[0]
      : null;
    if (next) offerNext(next);
  });
  video.addEventListener('error', () => { video.hidden = true; $('off-error').hidden = false; });

  // Épisode suivant déjà téléchargé : lancement automatique après un court compte à rebours.
  let countdown = null;
  function clearNext() {
    clearInterval(countdown);
    countdown = null;
    $('off-next').hidden = true;
  }
  function offerNext(next) {
    clearNext();
    const button = $('off-next');
    const label = next.subtitle || next.title;
    let left = 8;
    button.textContent = `Épisode suivant dans ${left} s : ${label}`;
    button.hidden = false;
    button.onclick = () => { clearNext(); play(next.id); };
    countdown = setInterval(() => {
      left -= 1;
      if (left <= 0) { clearNext(); play(next.id); } else button.textContent = `Épisode suivant dans ${left} s : ${label}`;
    }, 1000);
  }

  function closePlayer() {
    clearNext();
    savePosition();
    video.pause();
    video.removeAttribute('src');
    video.load();
    player.hidden = true;
    document.body.classList.remove('is-playing');
    current = null;
    render().catch(() => {});
  }
  $('off-close').addEventListener('click', closePlayer);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !player.hidden) closePlayer(); });
  window.addEventListener('pagehide', () => savePosition());

  // --- Actions ---------------------------------------------------------------------------------------------------------
  list.addEventListener('click', async (event) => {
    const btn = event.target.closest('button');
    if (!btn) return;
    try {
      if (btn.dataset.play) await play(btn.dataset.play);
      else if (btn.dataset.pause) await M.pause(btn.dataset.pause);
      else if (btn.dataset.resume) {
        const item = await M.get(btn.dataset.resume);
        if (item) await M.start({ id: item.id, src: item.src, proxy: item.proxy, order: item.order, title: item.title, subtitle: item.subtitle, poster: item.posterUrl, slug: item.slug, titleId: item.titleId, episodeId: item.episodeId });
      } else if (btn.dataset.delete) {
        const item = await M.get(btn.dataset.delete);
        if (item && confirm(`Supprimer « ${item.title} » de cet appareil ?`)) await M.remove(item.id);
      }
    } catch (e) {
      toast(e.message || 'Action impossible.', 'error');
    }
    scheduleRender();
  });

  clearBtn.addEventListener('click', async () => {
    if (!confirm('Supprimer tous les téléchargements de cet appareil ?')) return;
    for (const it of await M.list()) await M.remove(it.id);
    scheduleRender();
  });

  renderNet();
  render().catch(() => {});
})();
