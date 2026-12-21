'use strict';
/*
 * Mises à jour de l'application depuis le site : downloads/desktop/latest.yml (Windows) / latest-mac.yml (Mac).
 * - Vérifiée au lancement, toutes les 20 minutes, au retour sur la fenêtre (au plus toutes les 10 min) et dès qu'une page
 *   du site annonce une version plus récente (en-tête X-Moviz-Desktop-Latest) : la mise à jour part aussitôt.
 * - Windows : téléchargée en arrière-plan (partielle si possible, empreinte SHA-512 vérifiée), installée au redémarrage.
 * - Mac : sans signature Apple, l'installation automatique est impossible ; l'application propose le nouveau .dmg.
 */
const { app, shell } = require('electron');
const { EventEmitter } = require('node:events');
const site = require('./site');

const isMac = process.platform === 'darwin';
const EVERY = 20 * 60 * 1000;

function newer(a, b) {
  const pa = String(a).split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
}

class Updater extends EventEmitter {
  constructor() {
    super();
    this.state = { state: 'idle', version: '', percent: 0, notes: '', error: '' };
    this.lastCheck = 0;
    this.timer = null;
    this.au = null;
  }

  set(patch) {
    this.state = { ...this.state, ...patch };
    this.emit('state', this.state);
  }

  init() {
    if (!app.isPackaged && !process.env.MOVIZ_UPDATER_DEV) {
      this.set({ state: 'dev' });
      return;
    }
    // eslint-disable-next-line global-require
    const { autoUpdater } = require('electron-updater');
    this.au = autoUpdater;
    autoUpdater.logger = null;
    autoUpdater.autoDownload = !isMac;
    autoUpdater.autoInstallOnAppQuit = !isMac;
    autoUpdater.allowPrerelease = false;
    autoUpdater.allowDowngrade = false;
    autoUpdater.setFeedURL({ provider: 'generic', url: site.page('/downloads/desktop/'), channel: 'latest' });
    autoUpdater.on('checking-for-update', () => { if (this.state.state !== 'ready') this.set({ state: 'checking' }); });
    autoUpdater.on('update-not-available', () => { if (this.state.state !== 'ready') this.set({ state: 'idle', error: '' }); });
    autoUpdater.on('update-available', (info) => {
      this.set({ state: isMac ? 'manual' : 'downloading', version: info.version, percent: 0, notes: this.notes(info), error: '' });
    });
    autoUpdater.on('download-progress', (p) => this.set({ state: 'downloading', percent: Math.round(p.percent || 0) }));
    autoUpdater.on('update-downloaded', (info) => this.set({ state: 'ready', version: info.version, percent: 100, notes: this.notes(info) }));
    autoUpdater.on('error', (e) => {
      if (this.state.state === 'ready') return;
      this.set({ state: 'error', error: (e && e.message) || 'Mise à jour impossible' });
    });
    setTimeout(() => this.check(), 8000);
    this.timer = setInterval(() => this.check(), EVERY);
  }

  notes(info) {
    const n = info && info.releaseNotes;
    if (!n) return '';
    if (Array.isArray(n)) return n.map((x) => x.note || '').join('\n');
    return String(n).replace(/<[^>]+>/g, '');
  }

  /** Vérifie maintenant (au plus une fois par minute, sauf demande explicite). */
  check(force = false) {
    if (!this.au || ['downloading', 'ready'].includes(this.state.state)) return;
    if (!force && Date.now() - this.lastCheck < 60 * 1000) return;
    this.lastCheck = Date.now();
    this.au.checkForUpdates().catch((e) => this.set({ state: 'error', error: e.message }));
  }

  /** Fenêtre de nouveau au premier plan : vérification si la dernière date de plus de 10 minutes. */
  onFocus() {
    if (Date.now() - this.lastCheck > 10 * 60 * 1000) this.check();
  }

  /** Version annoncée par le site (en-tête de chaque page) : plus récente → vérification immédiate. */
  hint(version) {
    if (!version || !newer(version, app.getVersion())) return;
    if (this.state.version === version && ['downloading', 'ready', 'manual'].includes(this.state.state)) return;
    this.check(Date.now() - this.lastCheck > 15 * 1000);
  }

  /** Redémarre sur la nouvelle version (Windows) ou ouvre la page de téléchargement (Mac). */
  install() {
    if (this.state.state === 'manual' || isMac) {
      shell.openExternal(site.page('/application'));
      return;
    }
    if (this.state.state !== 'ready' || !this.au) return;
    this.emit('before-install');
    setImmediate(() => this.au.quitAndInstall(true, true));
  }
}

module.exports = { Updater, newer };
