'use strict';
/*
 * Page « Téléchargements » locale (moviz-app://offline/) : la même page que celle du site, servie depuis l'ordinateur.
 * - Tant que le site répond, l'application en garde une copie à jour (HTML de /offline + styles, scripts, polices, images),
 *   pour que la page reste identique au site après chaque mise à jour de celui-ci.
 * - Sans réseau (ou avant la première copie), elle utilise la version livrée avec l'application (src/offline-bundle).
 * - Les vidéos y sont lues depuis le fichier chiffré de l'ordinateur (moviz-media://), jamais depuis le site.
 * moviz-app://ui/… sert les pages internes (erreur de connexion).
 */
const { app } = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const site = require('./site');

const BUNDLE = path.join(__dirname, 'offline-bundle');
const UI = path.join(__dirname, 'ui');
const MIME = {
  html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8',
  woff2: 'font/woff2', woff: 'font/woff', png: 'image/png', svg: 'image/svg+xml', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  webp: 'image/webp', ico: 'image/x-icon', json: 'application/json',
};
const SAFE_NAME = /^[A-Za-z0-9_.-]{1,80}$/;
const MAX_ASSET = 6 * 1024 * 1024;

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https: moviz-media:",
  "media-src moviz-media:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join('; ');

class OfflineShell {
  constructor(getSession) {
    this.getSession = getSession;
    this.dir = path.join(app.getPath('userData'), 'offline-page');
    this.refreshing = null;
    this.lastRefresh = 0;
  }

  /** Copie la page du site (au plus toutes les 10 minutes ; appelée au lancement et quand le site a fini de charger). */
  refresh(force = false) {
    if (this.refreshing || (!force && Date.now() - this.lastRefresh < 10 * 60 * 1000)) return this.refreshing;
    this.refreshing = this.doRefresh()
      .then(() => { this.lastRefresh = Date.now(); })
      .catch(() => { this.lastRefresh = Date.now() - 8 * 60 * 1000; }) // nouvel essai dans 2 min
      .finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  async get(url, type) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 20000);
    try {
      const res = await this.getSession().fetch(url, { cache: 'no-store', credentials: 'omit', redirect: 'error', signal: ctl.signal });
      if (!res.ok) throw new Error(String(res.status));
      if (type && !(res.headers.get('content-type') || '').includes(type)) throw new Error('type');
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_ASSET) throw new Error('size');
      return buf;
    } finally {
      clearTimeout(t);
    }
  }

  async doRefresh() {
    const origin = site.origin();
    let html = (await this.get(site.page('/offline'), 'text/html')).toString('utf8');
    if (!html.includes('id="off-list"')) throw new Error('page inattendue');
    const files = new Map(); // nom local → adresse du site

    const local = (abs, folder) => {
      const u = new URL(abs);
      const name = path.posix.basename(u.pathname);
      if (!SAFE_NAME.test(name)) return null;
      const key = `${folder}/${name}`;
      files.set(key, u.origin + u.pathname + u.search);
      return key;
    };

    // Feuilles de style et scripts du site → copies locales (styles/…, scripts/…)
    html = html.replace(/(<(?:link|script)\b[^>]*?\b(?:href|src)=")([^"]+)("[^>]*>)/gi, (all, a, value, b) => {
      let abs;
      try { abs = new URL(value.replace(/&amp;/g, '&'), origin); } catch { return all; }
      if (abs.origin !== origin) return '';
      const ext = path.posix.extname(abs.pathname).slice(1).toLowerCase();
      if (ext === 'css') { const k = local(abs.href, 'css'); return k ? a + k + b : ''; }
      if (ext === 'js') { const k = local(abs.href, 'js'); return k ? a + k + b : ''; }
      if (['png', 'svg', 'ico', 'webp', 'jpg'].includes(ext)) { const k = local(abs.href, 'img'); return k ? a + k + b : ''; }
      return ''; // manifeste, etc. : inutile ici (balise entière retirée)
    });
    // Images (logo) et liens vers le site
    html = html.replace(/(<img\b[^>]*?\bsrc=")([^"]+)(")/gi, (all, a, value, b) => {
      let abs;
      try { abs = new URL(value.replace(/&amp;/g, '&'), origin); } catch { return all; }
      if (abs.origin !== origin) return all;
      const k = local(abs.href, 'img');
      return k ? a + k + b : all;
    });
    html = html.replace(/(<a\b[^>]*?\bhref=")(\/[^"]*)(")/gi, (all, a, value, b) => a + new URL(value, origin).href + b);
    html = html.replace(/<meta name="base-url" content="[^"]*">/, '<meta name="base-url" content="">');
    html = html.replace(/<link rel="manifest"[^>]*>/i, '');

    // Téléchargement des fichiers, puis des polices et images citées par les styles
    const out = new Map([['index.html', Buffer.from(html)]]);
    for (const [key, url] of files) out.set(key, await this.get(url));
    for (const [key, buf] of [...out]) {
      if (!key.endsWith('.css')) continue;
      const cssUrl = files.get(key);
      let css = buf.toString('utf8');
      const refs = [...css.matchAll(/url\(\s*["']?(?!data:)([^"')]+)["']?\s*\)/g)].map((m) => m[1]);
      for (const ref of new Set(refs)) {
        let abs;
        try { abs = new URL(ref, cssUrl); } catch { continue; }
        if (abs.origin !== origin) continue;
        const name = path.posix.basename(abs.pathname);
        if (!SAFE_NAME.test(name)) continue;
        const ext = path.posix.extname(name).slice(1).toLowerCase();
        const folder = ['woff2', 'woff', 'ttf'].includes(ext) ? 'fonts' : 'img';
        const k = `${folder}/${name}`;
        if (!out.has(k)) {
          try { out.set(k, await this.get(abs.href)); } catch { continue; }
        }
        css = css.split(ref).join(`../${k}`);
      }
      out.set(key, Buffer.from(css));
    }

    // Écriture dans un dossier temporaire puis remplacement d'un coup (jamais de page à moitié copiée)
    const tmp = this.dir + '.tmp';
    await fsp.rm(tmp, { recursive: true, force: true });
    for (const [key, buf] of out) {
      const file = path.join(tmp, ...key.split('/'));
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, buf);
    }
    await fsp.rm(this.dir, { recursive: true, force: true });
    await fsp.rename(tmp, this.dir);
  }

  /** Fichier demandé → chemin sûr (aucune sortie du dossier). */
  resolve(root, rel) {
    const clean = path.normalize(rel).replace(/^([/\\])+/, '');
    const file = path.join(root, clean);
    return file.startsWith(root + path.sep) || file === root ? file : null;
  }

  async serve(request) {
    const u = new URL(request.url);
    let rel = decodeURIComponent(u.pathname);
    if (rel === '/' || rel === '' || rel === '/offline' || rel === '/offline/') rel = '/index.html';
    let file = null;
    if (u.hostname === 'offline') {
      const cached = this.resolve(this.dir, rel);
      file = cached && fs.existsSync(cached) && fs.existsSync(path.join(this.dir, 'index.html')) ? cached : this.resolve(BUNDLE, rel);
    } else if (u.hostname === 'ui') {
      file = this.resolve(UI, rel);
    }
    if (!file) return new Response('Introuvable', { status: 404 });
    try {
      let body = await fsp.readFile(file);
      const ext = path.extname(file).slice(1).toLowerCase();
      if (ext === 'html') body = Buffer.from(body.toString('utf8').replace(/\{\{SITE\}\}/g, site.origin()));
      return new Response(body, {
        headers: {
          'Content-Type': MIME[ext] || 'application/octet-stream',
          'Content-Security-Policy': CSP,
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch {
      return new Response('Introuvable', { status: 404 });
    }
  }
}

module.exports = { OfflineShell };
