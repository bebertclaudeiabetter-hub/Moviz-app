'use strict';
/*
 * Rich Presence Discord intégrée : l'application lit l'activité du compte connecté (/api/desktop/presence, avec la session
 * de l'application) et l'affiche sur le profil Discord via l'application Discord de l'ordinateur.
 * Rien n'est envoyé si le compte Discord n'est pas lié sur le site, si la présence y est désactivée, ou si le réglage
 * « Rich Presence » de l'application est coupé.
 */
const { EventEmitter } = require('node:events');
const { DiscordIpc } = require('./discord-ipc');
const site = require('./site');
const { describe, offlineWatch } = require('./browse');

const cut = (s, n) => {
  s = String(s || '');
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};

/** État du site → activité Discord (« Regarde… » avec barre de progression et boutons), comme l'ancien lanceur. */
function toActivity(p) {
  if (!p || !p.active) return null;
  const name = p.site ? String(p.site) : 'Moviz';
  const details = p.details ? String(p.details) : name;
  const a = { type: 3, details: cut(details, 128), instance: false };
  const sub = [];
  if (!p.playing) sub.push('⏸ En pause');
  if (p.detail2) sub.push(String(p.detail2));
  if (sub.length) a.state = cut(sub.join(' · '), 128);
  const large = p.poster ? String(p.poster) : String(p.logo || '');
  const assets = {};
  if (large) { assets.large_image = large; assets.large_text = cut(details, 128); }
  if (p.logo) { assets.small_image = String(p.logo); assets.small_text = name; }
  if (Object.keys(assets).length) a.assets = assets;
  if (p.party && p.party.size) {
    const j = String(p.party.join || '');
    a.party = { id: 'moviz-' + j.slice(-8), size: [Math.min(Number(p.party.size) || 1, 12), 12] };
  }
  const buttons = [];
  if (p.url) buttons.push({ label: cut(`Voir sur ${name}`, 32), url: String(p.url) });
  if (p.party && p.party.join) buttons.push({ label: 'Rejoindre la séance', url: String(p.party.join) });
  if (buttons.length) a.buttons = buttons;
  const sig = JSON.stringify(a); // hors horodatages : Discord n'est mis à jour que si quelque chose change
  let start = 0;
  if (p.playing && Number(p.duration) > 0) {
    start = Date.now() - Math.floor(Number(p.position) || 0) * 1000;
    a.timestamps = { start, end: start + Math.floor(Number(p.duration) * 1000) };
  }
  return { activity: a, sig, start, label: a.details + (a.state ? ' — ' + a.state : '') };
}

/** Activité locale (navigation dans l'application ou lecture hors ligne) → même format que toActivity. */
function localActivity(desc, p, since) {
  const name = p.site ? String(p.site) : 'Moviz';
  const a = { type: 3, details: cut(desc.details, 128), instance: false };
  if (desc.state) a.state = cut(desc.state, 128);
  const assets = {};
  if (desc.image) { assets.large_image = desc.image; assets.large_text = cut(desc.details, 128); }
  else if (p.logo) { assets.large_image = String(p.logo); assets.large_text = name; }
  if (p.logo && desc.image) { assets.small_image = String(p.logo); assets.small_text = name; }
  if (Object.keys(assets).length) a.assets = assets;
  if (desc.url) a.buttons = [{ label: cut(desc.button || `Voir sur ${name}`, 32), url: String(desc.url) }];
  const sig = JSON.stringify(a);
  let start = since;
  if (desc.duration > 0) {
    start = desc.playing ? Date.now() - Math.floor(desc.position) * 1000 : 0;
    if (start) a.timestamps = { start, end: start + Math.floor(desc.duration * 1000) };
  } else if (since) {
    a.timestamps = { start: since };
  }
  return { activity: a, sig, start, label: a.details + (a.state ? ' — ' + a.state : '') };
}

class Presence extends EventEmitter {
  /** @param {() => Electron.Session} getSession */
  constructor(getSession, isEnabled) {
    super();
    this.getSession = getSession;
    this.isEnabled = isEnabled;
    this.ipc = new DiscordIpc();
    this.ipc.on('closed', () => { this.sig = 'unset'; this.update({ state: this.status.state === 'active' ? 'no-discord' : this.status.state }); });
    this.timer = null;
    this.sig = 'unset';
    this.start = 0;
    this.lastSent = 0;
    this.retryAt = 0;
    this.appId = '';
    this.mediaPlaying = false;
    this.visible = true;
    this.page = null;        // page ouverte dans l'application (navigation)
    this.pageKey = '';
    this.browseSince = 0;
    this.offlineMedia = null; // vidéo lue hors ligne
    this.status = { state: 'starting', label: 'Rich Presence…', user: '' };
  }

  update(patch) {
    const next = { ...this.status, ...patch };
    if (JSON.stringify(next) !== JSON.stringify(this.status)) {
      this.status = next;
      this.emit('status', next);
    }
  }

  run() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.tick().catch(() => {}).finally(() => this.run()), this.delay || 1500);
  }

  /** Lecture vidéo dans l'application : interrogation plus fréquente (la présence suit la lecture en direct). */
  setMediaPlaying(on) {
    if (this.mediaPlaying === on) return;
    this.mediaPlaying = on;
    if (on) { this.delay = 800; this.run(); }
  }

  setVisible(on) {
    if (this.visible === on) return;
    this.visible = on;
    this.delay = 500;
    this.run();
  }

  /** Page ouverte dans l'application : la présence suit aussitôt (fiche, recherche, profil, Ranked…). */
  setPage(info) {
    this.page = info || null;
    const key = info ? `${info.url}|${info.q || ''}|${info.ogTitle || info.h1 || ''}` : '';
    if (key === this.pageKey) return;
    this.pageKey = key;
    this.delay = 250;
    this.run();
  }

  /** Lecture hors ligne (page des téléchargements) : { title, subtitle, position, duration, playing } ou null. */
  setOfflineMedia(media) {
    const prev = this.offlineMedia;
    this.offlineMedia = media && media.title ? media : null;
    if (JSON.stringify(prev) === JSON.stringify(this.offlineMedia)) return;
    this.delay = 250;
    this.run();
  }

  /** Ce qu'il faut afficher : lecture sur le site > lecture hors ligne > navigation dans l'application > autre appareil. */
  pick(p) {
    const full = p.mode === 'full';
    if (p.active && p.kind !== 'menu') { this.browseSince = 0; return toActivity(p); }
    const off = offlineWatch(this.offlineMedia, full);
    if (off) { this.browseSince = 0; return localActivity(off, p, 0); }
    const desc = this.visible ? describe(this.page, full) : null;
    if (desc) {
      if (!this.browseSince || this.browseKey !== desc.key) { this.browseSince = Date.now(); this.browseKey = desc.key; }
      return localActivity(desc, p, this.browseSince);
    }
    this.browseSince = 0;
    return p.active ? toActivity(p) : null;
  }

  /** Coupe ou relance la présence (menu de l'application). */
  async refresh() {
    if (!this.isEnabled()) await this.clear(true);
    this.sig = 'unset';
    this.delay = 300;
    this.run();
  }

  async fetchState() {
    const ses = this.getSession();
    const res = await ses.fetch(site.page('/api/desktop/presence'), {
      headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'Cache-Control': 'no-cache' },
      credentials: 'include',
      cache: 'no-store',
      redirect: 'manual',
    });
    if (res.status === 401 || res.status === 403 || res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) return { signedOut: true };
    if (!res.ok) throw new Error(`Moviz a répondu ${res.status}`);
    return res.json();
  }

  async tick() {
    if (!this.isEnabled()) {
      this.delay = 15000;
      await this.clear(true);
      this.update({ state: 'off', label: 'Rich Presence désactivée', user: '' });
      return;
    }
    let p;
    try {
      p = await this.fetchState();
    } catch {
      this.delay = 15000;
      this.update({ state: 'error', label: 'Moviz injoignable' });
      return;
    }
    if (p.signedOut) {
      this.delay = 20000;
      await this.clear(true);
      this.update({ state: 'signed-out', label: 'Connecte-toi pour la Rich Presence', user: '' });
      return;
    }
    if (!p.linked) {
      this.delay = 30000;
      await this.clear(true);
      this.update({ state: 'unlinked', label: 'Discord non lié', user: '', linkUrl: p.linkUrl || '' });
      return;
    }
    if (p.appId) this.appId = String(p.appId).replace(/\D/g, '');
    if (!this.appId) {
      this.delay = 60000;
      this.update({ state: 'error', label: "Client ID Discord manquant (réglages du site)" });
      return;
    }
    if (!p.ok || p.mode === 'off') {
      this.delay = 20000;
      await this.clear(true);
      this.update({ state: 'disabled', label: 'Présence coupée dans Mon compte › Discord', linkUrl: p.linkUrl || '' });
      return;
    }
    const want = this.pick(p);
    // Rythme : 1 s en lecture, 4 s en pause ou en navigation, 10 s sans activité (fenêtre cachée : 20 s)
    this.delay = want ? ((p.active && p.kind !== 'menu' && p.playing) || this.mediaPlaying ? 1000 : 4000) : (this.visible ? 10000 : 20000);
    const sig = want ? want.sig : 'none';
    const drifted = want && want.start > 0 && this.start > 0 && Math.abs(want.start - this.start) > 4000; // avance / retour rapide
    if (this.sig === sig && !drifted) {
      if (!want) this.update({ state: 'idle', label: this.ipc.connected ? 'Discord connecté' : 'Prête — lance un film' });
      return;
    }
    if (!want && !this.ipc.connected) { // rien à afficher et pas encore connecté : inutile d'ouvrir Discord
      this.sig = 'none';
      this.start = 0;
      this.update({ state: 'idle', label: 'Prête — lance un film' });
      return;
    }
    if (Date.now() - this.lastSent < 1200) return; // Discord limite la fréquence des mises à jour
    if (!(await this.ensureDiscord())) return;
    try {
      await this.ipc.setActivity(want ? want.activity : null);
      this.sig = sig;
      this.start = want ? want.start : 0;
      this.lastSent = Date.now();
      this.update(want
        ? { state: 'active', label: want.label, user: this.status.user }
        : { state: 'idle', label: 'Discord connecté', user: this.status.user });
    } catch (e) {
      if (e.code === 'REFUSED') { this.sig = sig; this.update({ state: 'error', label: `Refusé par Discord : ${e.message}` }); }
      else this.ipc.close();
    }
  }

  async ensureDiscord() {
    if (this.ipc.connected) return true;
    if (Date.now() < this.retryAt) return false;
    try {
      const user = await this.ipc.connect(this.appId);
      this.update({ user: user ? (user.global_name || user.username || '') : '' });
      return true;
    } catch (e) {
      this.retryAt = Date.now() + (e.code === 'NO_DISCORD' ? 5000 : 8000);
      this.update({ state: 'no-discord', label: e.code === 'NO_DISCORD' ? "Ouvre l'application Discord" : e.message });
      return false;
    }
  }

  /** Efface l'activité (et ferme la connexion si demandé). */
  async clear(disconnect = false) {
    if (this.ipc.connected && this.sig !== 'none' && this.sig !== 'unset') {
      try { await this.ipc.setActivity(null); } catch { /* Discord fermé entre-temps */ }
    }
    this.sig = 'none';
    this.start = 0;
    if (disconnect) this.ipc.close();
  }

  begin() {
    this.delay = 2500;
    this.run();
  }

  async stop() {
    clearTimeout(this.timer);
    this.timer = null;
    await this.clear(true);
  }
}

module.exports = { Presence, toActivity };
