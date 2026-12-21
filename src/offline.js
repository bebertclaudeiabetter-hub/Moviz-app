'use strict';
/*
 * Téléchargements hors ligne de l'application.
 *
 * - Récupération directe depuis le serveur vidéo (VPS) : la passerelle /stream/… du site vérifie le compte puis redirige vers
 *   le lien signé du VPS (lié à la session de l'application) ; les morceaux sont ensuite demandés directement au VPS,
 *   6 connexions en parallèle (le site ne relaie rien). Reprise automatique (coupure, fermeture de l'application, lien expiré).
 * - Fichier chiffré sur le disque : AES-256-CTR avec une clé propre à chaque film, elle-même chiffrée par une clé maîtresse
 *   protégée par le système (DPAPI sous Windows, trousseau sous macOS). Copié ailleurs, le fichier est illisible.
 * - Lecture : protocole interne moviz-media://video/<id>, déchiffré à la volée (plages d'octets → déplacement instantané).
 *   Il n'existe qu'à l'intérieur de l'application.
 */
const { app, safeStorage } = require('electron');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const site = require('./site');

const CHUNK = 8 * 1024 * 1024; // multiple de 16 : chaque morceau démarre sur un bloc AES
const PARALLEL_DIRECT = 6;     // serveur vidéo : 8 connexions max par session (nginx), on en laisse pour la lecture
const PARALLEL_SITE = 2;       // vidéo servie par l'hébergement du site : on le ménage
const STALL_MS = 30000;
const RETRIES = 6;
const LINK_TTL = 5 * 3600 * 1000; // lien du VPS réutilisé au plus 5 h (il expire à 6 h)
const EXT_MIME = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska' };
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const problem = (message, flags = {}) => Object.assign(new Error(message), flags);
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(problem('Annulé', { abort: true })); }, { once: true });
});

/** IV du bloc AES n° `block` : IV initial (128 bits, gros-boutiste) + numéro du bloc. */
function ivAt(iv, block) {
  let n = (BigInt('0x' + iv.toString('hex')) + BigInt(block)) % (1n << 128n);
  const out = Buffer.alloc(16);
  for (let i = 15; i >= 0; i--) { out[i] = Number(n & 0xffn); n >>= 8n; }
  return out;
}

/** Affiche : adresse https (relative au site si besoin). */
function posterOf(value) {
  try {
    const u = new URL(String(value || ''), site.origin());
    return value && u.protocol === 'https:' ? u.href : '';
  } catch {
    return '';
  }
}

function cipherAt(key, iv, offset, decrypt = false) {
  const c = (decrypt ? crypto.createDecipheriv : crypto.createCipheriv)('aes-256-ctr', key, ivAt(iv, Math.floor(offset / 16)));
  const skip = offset % 16;
  if (skip) c.update(Buffer.alloc(skip));
  return c;
}

class OfflineStore extends EventEmitter {
  constructor(getSession) {
    super();
    this.getSession = getSession;
    this.root = path.join(app.getPath('userData'), 'offline');
    this.items = new Map();
    this.queue = [];
    this.active = null;
    this.master = null;
    this.emitTimers = new Map();
  }

  // --- Clés -----------------------------------------------------------------------------------------------------
  loadMaster() {
    const file = path.join(this.root, 'vault.bin');
    const secure = safeStorage.isEncryptionAvailable();
    try {
      const raw = fs.readFileSync(file);
      if (raw.subarray(0, 4).toString() === 'RAW:') this.master = Buffer.from(raw.subarray(4).toString(), 'hex');
      else this.master = Buffer.from(safeStorage.decryptString(raw), 'hex');
      if (this.master.length === 32) return;
    } catch { /* première utilisation, ou coffre illisible (autre compte Windows) */ }
    this.master = crypto.randomBytes(32);
    const hex = this.master.toString('hex');
    fs.writeFileSync(file, secure ? safeStorage.encryptString(hex) : Buffer.from('RAW:' + hex), { mode: 0o600 });
    // Une nouvelle clé maîtresse rend les anciens fichiers illisibles : ils seront retéléchargés
    for (const it of this.items.values()) this.resetData(it);
  }

  wrap(key) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', this.master, iv);
    const ct = Buffer.concat([c.update(key), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), ct]).toString('hex');
  }

  unwrap(hex) {
    const b = Buffer.from(hex, 'hex');
    const d = crypto.createDecipheriv('aes-256-gcm', this.master, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]);
  }

  keyOf(it) {
    if (!it._key) it._key = this.unwrap(it.key);
    return it._key;
  }

  // --- Disque -----------------------------------------------------------------------------------------------------
  dir(id) { return path.join(this.root, id); }
  dataFile(id) { return path.join(this.dir(id), 'data.bin'); }
  posterFile(id) { return path.join(this.dir(id), 'poster.bin'); }

  persist(it, now = false) {
    clearTimeout(it._saveTimer);
    const write = () => {
      const { _key, _saveTimer, _have, _live, ...meta } = it;
      meta.have = [...it._have];
      try {
        fs.mkdirSync(this.dir(it.id), { recursive: true });
        fs.writeFileSync(path.join(this.dir(it.id), 'meta.tmp'), JSON.stringify(meta));
        fs.renameSync(path.join(this.dir(it.id), 'meta.tmp'), path.join(this.dir(it.id), 'meta.json'));
      } catch { /* dossier supprimé entre-temps */ }
    };
    if (now) write(); else it._saveTimer = setTimeout(write, 1500);
  }

  resetData(it) {
    try { fs.rmSync(this.dataFile(it.id), { force: true }); } catch { /* absent */ }
    it._have = new Set();
    it._key = null;
    it.key = this.master ? this.wrap(crypto.randomBytes(32)) : '';
    it.iv = crypto.randomBytes(16).toString('hex');
    it.size = 0;
    it.chunks = 0;
    it.fetchUrl = '';
    if (it.status === 'done') it.status = 'paused';
  }

  async init() {
    fs.mkdirSync(this.root, { recursive: true });
    for (const name of fs.readdirSync(this.root)) {
      if (!ID_RE.test(name)) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(this.dir(name), 'meta.json'), 'utf8'));
        meta._have = new Set(meta.have || []);
        delete meta.have;
        this.items.set(meta.id, meta);
      } catch { /* dossier incomplet : ignoré */ }
    }
    this.loadMaster();
    for (const it of this.items.values()) {
      // Fichier manquant ou tronqué : le film repasse en pause pour être complété
      if (it.status === 'done') {
        const st = fs.statSync(this.dataFile(it.id), { throwIfNoEntry: false });
        if (!st || st.size !== it.size || it._have.size < it.chunks) { it.status = 'paused'; this.persist(it, true); }
      }
      try { this.keyOf(it); } catch { this.resetData(it); this.persist(it, true); }
      if (['downloading', 'queued', 'waiting'].includes(it.status)) this.queue.push(it.id);
    }
    this.pump();
  }

  // --- Vue publique -------------------------------------------------------------------------------------------------
  view(it) {
    if (!it) return null;
    const stored = Math.min(it.size || 0, it._have.size * (it.chunkSize || CHUNK));
    const live = this.active && this.active.id === it.id ? this.active.live : 0;
    const hasPoster = fs.existsSync(this.posterFile(it.id));
    return {
      id: it.id, titleId: it.titleId, episodeId: it.episodeId, slug: it.slug, title: it.title, subtitle: it.subtitle,
      src: it.src, proxy: it.proxy, order: it.order, posterUrl: it.posterUrl,
      posterLocal: hasPoster ? `moviz-media://poster/${encodeURIComponent(it.id)}` : '',
      size: it.size || 0, done: it._have.size, chunks: it.chunks || 0, chunkSize: it.chunkSize || CHUNK,
      percent: it.status === 'done' ? 100 : (it.size ? Math.min(99.9, ((stored + live) / it.size) * 100) : 0),
      speed: this.active && this.active.id === it.id ? this.active.speed : 0,
      status: it.status, error: it.error || '', note: it.note || '', via: it.via || '',
      position: it.position || 0, duration: it.duration || 0, createdAt: it.createdAt, completedAt: it.completedAt || 0,
    };
  }

  list() { return [...this.items.values()].map((it) => this.view(it)); }
  get(id) { return this.view(this.items.get(id)); }

  changed(id, now = false) {
    if (now) { clearTimeout(this.emitTimers.get(id)); this.emitTimers.delete(id); this.emit('change', id); return; }
    if (this.emitTimers.has(id)) return;
    this.emitTimers.set(id, setTimeout(() => { this.emitTimers.delete(id); this.emit('change', id); }, 350));
  }

  setNote(it, note) { it.note = note; this.changed(it.id); }

  async estimate() {
    const usage = [...this.items.values()].reduce((n, it) => n + Math.min(it.size || 0, it._have.size * (it.chunkSize || CHUNK)), 0);
    try {
      const s = await fsp.statfs(this.root);
      const free = Number(s.bavail) * Number(s.bsize);
      return { usage, quota: usage + free };
    } catch {
      return { usage, quota: 0 };
    }
  }

  // --- Actions --------------------------------------------------------------------------------------------------------
  async start(spec) {
    const id = String(spec && spec.id || '');
    if (!ID_RE.test(id)) throw problem('Téléchargement invalide.');
    const src = String(spec.src || '');
    if (!site.isSite(src)) throw problem('Adresse de vidéo refusée.');
    const proxy = spec.proxy && site.isSite(spec.proxy) ? String(spec.proxy) : '';
    let it = this.items.get(id);
    if (it && it.status === 'done') return this.view(it);
    if (!it) {
      it = {
        id, titleId: Number(spec.titleId) || 0, episodeId: Number(spec.episodeId) || 0, slug: String(spec.slug || '').slice(0, 200),
        title: String(spec.title || 'Vidéo').slice(0, 300), subtitle: String(spec.subtitle || '').slice(0, 300),
        src, proxy, order: Number(spec.order) || 0, posterUrl: posterOf(spec.poster),
        status: 'queued', error: '', note: '', chunkSize: CHUNK, createdAt: Date.now(), position: 0, duration: 0,
        _have: new Set(),
      };
      this.resetData(it);
      this.items.set(id, it);
    } else {
      // Relance depuis la fiche : nouveau jeton de lecture (l'ancien a pu expirer)
      it.src = src;
      if (proxy) it.proxy = proxy;
      it.fetchUrl = '';
    }
    it.status = 'queued';
    it.error = '';
    it.note = '';
    this.persist(it, true);
    if (!this.queue.includes(id) && !(this.active && this.active.id === id)) this.queue.push(id);
    this.changed(id, true);
    this.pump();
    return this.view(it);
  }

  async pause(id) {
    const i = this.queue.indexOf(id);
    if (i >= 0) this.queue.splice(i, 1);
    const it = this.items.get(id);
    if (this.active && this.active.id === id) { this.active.stop = true; this.active.ctl.abort(); return; }
    if (it && it.status !== 'done') { it.status = 'paused'; this.persist(it, true); this.changed(id, true); }
  }

  async remove(id) {
    const i = this.queue.indexOf(id);
    if (i >= 0) this.queue.splice(i, 1);
    if (this.active && this.active.id === id) {
      this.active.stop = true;
      this.active.removed = true;
      this.active.ctl.abort();
      return;
    }
    this.items.delete(id);
    await fsp.rm(this.dir(id), { recursive: true, force: true }).catch(() => {});
    this.changed(id, true);
  }

  async setPosition(id, position, duration) {
    const it = this.items.get(id);
    if (!it) return;
    it.position = Math.max(0, Math.floor(Number(position) || 0));
    if (Number(duration) > 0) it.duration = Math.floor(Number(duration));
    this.persist(it);
  }

  pump() {
    if (this.active || !this.queue.length) return;
    const id = this.queue.shift();
    this.run(id).finally(() => { this.active = null; this.pump(); });
  }

  // --- Téléchargement -------------------------------------------------------------------------------------------------
  /** Demande la première octet : suit la redirection du site vers le serveur vidéo et renvoie l'adresse finale + la taille. */
  async probe(url, signal) {
    const ses = this.getSession();
    const ctl = new AbortController();
    const relay = () => ctl.abort();
    signal.addEventListener('abort', relay, { once: true });
    const t = setTimeout(() => ctl.abort(), 25000);
    let res;
    try {
      res = await ses.fetch(url, { headers: { Range: 'bytes=0-0' }, credentials: 'include', cache: 'no-store', redirect: 'follow', signal: ctl.signal });
    } catch (e) {
      if (signal.aborted) throw problem('Annulé', { abort: true });
      throw problem('Le serveur de la vidéo ne répond pas.', { retry: true });
    } finally {
      clearTimeout(t);
      signal.removeEventListener('abort', relay);
    }
    let reason = '';
    if ((res.headers.get('content-type') || '').includes('json')) reason = ((await res.json().catch(() => null)) || {}).error || '';
    else res.body && res.body.cancel().catch(() => {});
    if (res.status === 401) throw problem('Session expirée : reconnecte-toi dans l\'application.', { fatal: true });
    if (res.status === 403 || res.status === 410) throw problem(reason || 'Lien de la vidéo expiré : rouvre la fiche et relance le téléchargement.', { fatal: true, expired: true });
    if (res.status !== 206) throw problem(reason || `Téléchargement impossible (erreur ${res.status}).`, { fatal: res.status !== 503 && res.status < 500, retry: res.status >= 500 });
    const total = /\/(\d+)$/.exec(res.headers.get('content-range') || '');
    if (!total) throw problem('Taille de la vidéo inconnue.', { fatal: true });
    const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const ext = (new URL(res.url || url).pathname.split('.').pop() || '').toLowerCase();
    return {
      url: res.url || url,
      size: Number(total[1]),
      mime: type.startsWith('video/') ? type : (EXT_MIME[ext] || 'video/mp4'),
      etag: res.headers.get('etag') || '',
    };
  }

  async resolve(it, job) {
    try {
      return await this.probe(it.src, job.ctl.signal);
    } catch (e) {
      if (e.abort || !it.proxy || e.expired) throw e;
      const info = await this.probe(it.proxy, job.ctl.signal); // vidéo hébergée ailleurs : relais du site
      return { ...info, proxied: true };
    }
  }

  async run(id) {
    const it = this.items.get(id);
    if (!it || it.status === 'done') return;
    const job = { id, ctl: new AbortController(), stop: false, removed: false, live: 0, partial: new Map(), speed: 0, bytes: 0, t0: Date.now() };
    this.active = job;
    it.status = 'downloading';
    it.error = '';
    this.setNote(it, 'Connexion au serveur de la vidéo…');
    let fh = null;
    try {
      let info = null;
      if (!it.fetchUrl || Date.now() - (it.fetchAt || 0) > LINK_TTL) {
        info = await this.withRetry(job, () => this.resolve(it, job));
        if (it.size && (info.size !== it.size || (it.etag && info.etag && it.etag !== info.etag))) {
          this.resetData(it); // le fichier a changé sur le serveur : on repart de zéro
        }
        Object.assign(it, { fetchUrl: info.url, fetchAt: Date.now(), size: info.size, mime: info.mime, etag: info.etag || it.etag || '' });
        it.via = info.proxied ? 'relais du site' : (site.isSite(info.url) ? 'site' : 'serveur vidéo');
      }
      it.chunkSize = it.chunkSize || CHUNK;
      it.chunks = Math.ceil(it.size / it.chunkSize);
      await this.ensureSpace(it);
      fh = await fsp.open(this.dataFile(id), fs.existsSync(this.dataFile(id)) ? 'r+' : 'w+');
      const st = await fh.stat();
      if (st.size !== it.size) await fh.truncate(it.size);
      this.persist(it, true);
      this.fetchPoster(it);
      this.setNote(it, '');

      const todo = [];
      for (let i = 0; i < it.chunks; i++) if (!it._have.has(i)) todo.push(i);
      let next = 0;
      let failure = null;
      const parallel = it.via === 'serveur vidéo' ? PARALLEL_DIRECT : PARALLEL_SITE;
      const key = this.keyOf(it);
      const iv = Buffer.from(it.iv, 'hex');
      const worker = async () => {
        try {
          while (!job.stop) {
            const k = next++;
            if (k >= todo.length) return;
            await this.fetchChunk(it, job, fh, key, iv, todo[k]);
            it._have.add(todo[k]);
            job.partial.delete(todo[k]);
            this.persist(it);
            this.changed(id);
          }
        } catch (e) {
          failure = failure || e;
          job.ctl.abort();
        }
      };
      await Promise.all(Array.from({ length: Math.min(parallel, todo.length) }, worker));
      if (job.stop) throw problem('Annulé', { abort: true });
      if (failure) throw failure;
      if (it._have.size < it.chunks) throw problem('Téléchargement incomplet, réessaie.');
      await fh.sync().catch(() => {});
      it.status = 'done';
      it.completedAt = Date.now();
      it.note = '';
      it.fetchUrl = '';
      this.persist(it, true);
      this.emit('completed', this.view(it));
    } catch (e) {
      if (job.removed) {
        // suppression demandée pendant le téléchargement
      } else if (e.abort || job.stop) {
        it.status = 'paused';
        it.note = '';
      } else {
        it.status = 'error';
        it.error = e.message || 'Téléchargement interrompu.';
        it.note = '';
        if (e.expired) it.fetchUrl = '';
        this.emit('failed', this.view(it));
      }
      if (!job.removed) this.persist(it, true);
    } finally {
      if (fh) await fh.close().catch(() => {});
      if (job.removed) {
        this.items.delete(id);
        await fsp.rm(this.dir(id), { recursive: true, force: true }).catch(() => {});
      }
      this.changed(id, true);
    }
  }

  async withRetry(job, fn) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        if (e.abort || e.fatal || attempt >= RETRIES) throw e;
        await sleep(Math.min(16000, 1000 * 2 ** attempt), job.ctl.signal);
      }
    }
  }

  async ensureSpace(it) {
    const need = it.size - Math.min(it.size, it._have.size * it.chunkSize);
    try {
      const s = await fsp.statfs(this.root);
      const free = Number(s.bavail) * Number(s.bsize);
      if (free < need + 256 * 1024 * 1024) {
        const gb = (n) => (n / 1024 ** 3).toFixed(1).replace('.', ',') + ' Go';
        throw problem(`Espace disque insuffisant (${gb(free)} libres, ${gb(need)} nécessaires).`, { fatal: true });
      }
    } catch (e) {
      if (e.fatal) throw e;
    }
  }

  /** Un morceau : demandé au serveur vidéo, chiffré à la volée, écrit à sa place dans le fichier. */
  async fetchChunk(it, job, fh, key, iv, index) {
    const start = index * it.chunkSize;
    const end = Math.min(it.size - 1, start + it.chunkSize - 1);
    const expected = end - start + 1;
    const ses = this.getSession();
    let relinked = false;
    for (let attempt = 0; ; attempt++) {
      const ctl = new AbortController();
      const relay = () => ctl.abort();
      job.ctl.signal.addEventListener('abort', relay, { once: true });
      let stalled = false;
      let timer = null;
      const arm = () => { clearTimeout(timer); timer = setTimeout(() => { stalled = true; ctl.abort(); }, STALL_MS); };
      try {
        arm();
        const res = await ses.fetch(it.fetchUrl, { headers: { Range: `bytes=${start}-${end}` }, credentials: 'include', cache: 'no-store', redirect: 'follow', signal: ctl.signal });
        if ((res.status === 403 || res.status === 410) && !relinked) {
          // Lien du serveur vidéo expiré : nouveau lien via la passerelle du site (le compte est revérifié)
          res.body && res.body.cancel().catch(() => {});
          relinked = true;
          const info = await this.resolve(it, job);
          if (info.size !== it.size) throw problem('Le fichier a changé sur le serveur : supprime et relance le téléchargement.', { fatal: true });
          it.fetchUrl = info.url;
          it.fetchAt = Date.now();
          attempt--;
          continue;
        }
        if (res.status === 401) throw problem('Session expirée : reconnecte-toi dans l\'application.', { fatal: true });
        if (res.status === 403 || res.status === 404 || res.status === 410 || res.status === 416) throw problem(`Vidéo inaccessible (erreur ${res.status}).`, { fatal: true, expired: res.status !== 416 });
        if (res.status === 200) throw problem('Le serveur ne permet pas le téléchargement par morceaux.', { fatal: true });
        if (res.status === 429) throw problem('Trop de connexions simultanées', { retry: true });
        if (res.status !== 206) throw problem(`erreur ${res.status}`);
        const cipher = cipherAt(key, iv, start);
        const reader = res.body.getReader();
        let pos = start;
        let got = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          arm();
          if (got + value.length > expected) throw problem('réponse trop longue');
          const enc = cipher.update(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
          await fh.write(enc, 0, enc.length, pos);
          pos += enc.length;
          got += value.length;
          this.progress(job, index, got, value.length);
        }
        if (got !== expected) throw problem('morceau incomplet');
        return;
      } catch (e) {
        if (job.ctl.signal.aborted) throw problem('Annulé', { abort: true });
        if (e.fatal || attempt >= RETRIES) {
          throw e.fatal ? e : problem(`Téléchargement interrompu : ${stalled ? `aucune donnée depuis ${STALL_MS / 1000} s` : e.message}.`);
        }
        job.partial.set(index, 0);
        this.setNote(it, `Nouvelle tentative ${attempt + 1}/${RETRIES}${stalled ? ' (connexion bloquée)' : ''}`);
        await sleep(Math.min(16000, 1000 * 2 ** attempt), job.ctl.signal);
      } finally {
        clearTimeout(timer);
        job.ctl.signal.removeEventListener('abort', relay);
      }
    }
  }

  progress(job, index, got, delta) {
    job.partial.set(index, got);
    job.live = [...job.partial.values()].reduce((n, v) => n + v, 0);
    job.bytes += delta;
    const dt = (Date.now() - job.t0) / 1000;
    if (dt >= 2) { job.speed = Math.round(job.bytes / dt); job.bytes = 0; job.t0 = Date.now(); }
    this.changed(job.id);
  }

  /** Affiche du film (facultative, jamais bloquante). */
  fetchPoster(it) {
    if (!it.posterUrl || fs.existsSync(this.posterFile(it.id))) return;
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 15000);
    this.getSession().fetch(it.posterUrl, { signal: ctl.signal })
      .then((r) => (r.ok ? r.arrayBuffer() : null))
      .then((buf) => { if (buf && buf.byteLength < 5 * 1024 * 1024) fs.writeFileSync(this.posterFile(it.id), Buffer.from(buf)); })
      .then(() => this.changed(it.id))
      .catch(() => {})
      .finally(() => clearTimeout(t));
  }

  // --- Lecture : moviz-media:// ---------------------------------------------------------------------------------------
  async serve(request) {
    const url = new URL(request.url);
    const id = decodeURIComponent(url.pathname.replace(/^\//, ''));
    const it = this.items.get(id);
    if (!it || !ID_RE.test(id)) return new Response('Introuvable', { status: 404 });
    if (url.hostname === 'poster') {
      try {
        return new Response(await fsp.readFile(this.posterFile(id)), { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=3600' } });
      } catch {
        return new Response('', { status: 404 });
      }
    }
    if (url.hostname !== 'video' || it.status !== 'done') return new Response('Vidéo incomplète', { status: 404 });
    const size = it.size;
    let start = 0;
    let end = size - 1;
    const m = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') || '');
    if (m) {
      if (m[1] === '') { start = Math.max(0, size - Number(m[2])); } else { start = Number(m[1]); if (m[2] !== '') end = Math.min(size - 1, Number(m[2])); }
      if (start >= size || start > end) {
        return new Response('', { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
      }
    }
    let key;
    try { key = this.keyOf(it); } catch { return new Response('Clé illisible', { status: 500 }); }
    const decipher = cipherAt(key, Buffer.from(it.iv, 'hex'), start, true);
    const stream = fs.createReadStream(this.dataFile(id), { start, end, highWaterMark: 1024 * 1024 });
    stream.on('error', (e) => decipher.destroy(e));
    stream.pipe(decipher);
    return new Response(Readable.toWeb(decipher), {
      status: m ? 206 : 200,
      headers: {
        'Content-Type': it.mime || 'video/mp4',
        'Content-Length': String(end - start + 1),
        'Accept-Ranges': 'bytes',
        ...(m ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
        'Cache-Control': 'no-store',
      },
    });
  }

  /** Arrêt de l'application : le téléchargement en cours reprendra au prochain lancement. */
  shutdown() {
    if (this.active) {
      const it = this.items.get(this.active.id);
      this.active.ctl.abort();
      if (it) { it.status = 'queued'; this.persist(it, true); }
    }
    for (const it of this.items.values()) { if (it._saveTimer) this.persist(it, true); }
  }
}

module.exports = { OfflineStore, ivAt, cipherAt, CHUNK };
