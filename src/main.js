'use strict';
/*
 * Moviz — application de bureau (Windows / Mac).
 * Fenêtre : barre de titre maison (DA Orbite) + le site Moviz en direct (mêmes pages, mêmes liens, même compte) : toute mise à
 * jour du site est visible aussitôt. Autour : Rich Presence Discord intégrée, téléchargements chiffrés lus en local,
 * mises à jour automatiques de l'application, zone de notification, liens moviz://.
 */
const {
  app, BaseWindow, BrowserWindow, WebContentsView, session, protocol, ipcMain, Menu, Tray, shell, nativeImage,
  powerSaveBlocker, dialog, Notification, net, screen,
} = require('electron');
const path = require('node:path');
const settings = require('./settings');
const site = require('./site');
const { Presence } = require('./presence');
const { Updater } = require('./updater');
const { OfflineStore } = require('./offline');
const { OfflineShell } = require('./offline-shell');

const isMac = process.platform === 'darwin';
const TB_H = 40;
const PARTITION = 'persist:moviz';
const UI = (f) => path.join(__dirname, 'ui', f);
const ICON = UI('img/icon.png');
const OFFLINE_URL = 'moviz-app://offline/index.html';

protocol.registerSchemesAsPrivileged([
  { scheme: 'moviz-media', privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true } },
  { scheme: 'moviz-app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

if (process.platform === 'win32') app.setAppUserModelId('fr.moviz.desktop');
app.commandLine.appendSwitch('disable-features', 'HardwareMediaKeyHandling'); // les touches multimédia restent au lecteur du site

let win = null;        // fenêtre principale (BaseWindow)
let titleView = null;  // barre de titre
let siteView = null;   // le site
let splash = null;
let splashAt = 0;      // moment où l'écran de démarrage s'est affiché
let revealedAt = 0;
let tray = null;
let ses = null;
let quitting = false;
let htmlFullscreen = false;
let fullscreenByHtml = false;
let blocker = -1;
let pendingLink = null;
let trayHintShown = false;
const chromeState = {};

const presence = new Presence(() => ses, () => settings.get('presence'));
const updater = new Updater();
let store = null;
let shellPage = null;

// --- Une seule instance ; liens moviz:// ----------------------------------------------------------------------------
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    const link = argv.find((a) => a.startsWith('moviz://'));
    if (link) openDeepLink(link);
    else showWindow();
  });
  app.on('open-url', (e, link) => { e.preventDefault(); openDeepLink(link); });
  // Liens moviz:// : enregistrés par l'application installée seulement (pas par la version de développement)
  if (app.isPackaged) app.setAsDefaultProtocolClient('moviz');
  pendingLink = process.argv.find((a) => a.startsWith('moviz://')) || null;
  app.whenReady().then(boot);
}

function openDeepLink(link) {
  const url = site.fromDeepLink(link);
  if (!url) return;
  if (siteView) { siteView.webContents.loadURL(url); showWindow(); } else pendingLink = link;
}

// --- Session : agent utilisateur, protocoles, permissions, en-têtes ----------------------------------------------------
function setupSession() {
  ses = session.fromPartition(PARTITION);
  const ua = ses.getUserAgent()
    .replace(/\s(?:moviz-desktop|Moviz)\/\S+/gi, '')
    .replace(/\sElectron\/\S+/, '');
  const full = `${ua} MovizDesktop/${app.getVersion()} (${process.platform})`;
  ses.setUserAgent(full, 'fr-FR,fr;q=0.9,en;q=0.6');
  app.userAgentFallback = full;

  store = new OfflineStore(() => ses);
  shellPage = new OfflineShell(() => ses);

  const allowedReferrer = (req) => {
    const ref = req.referrer || '';
    return !ref || ref.startsWith('moviz-app://') || site.isSite(ref);
  };
  ses.protocol.handle('moviz-media', (req) => (allowedReferrer(req) ? store.serve(req) : new Response('', { status: 403 })));
  ses.protocol.handle('moviz-app', (req) => shellPage.serve(req));

  const SAFE_PERMS = new Set(['fullscreen', 'notifications', 'clipboard-sanitized-write', 'pointerLock', 'keyboardLock']);
  const okOrigin = (url) => site.isSite(url) || String(url || '').startsWith('moviz-app://');
  ses.setPermissionRequestHandler((wc, perm, cb, details) => cb(SAFE_PERMS.has(perm) && okOrigin(details.requestingUrl || wc.getURL())));
  ses.setPermissionCheckHandler((_wc, perm, origin) => SAFE_PERMS.has(perm) && okOrigin(origin));
  ses.setDevicePermissionHandler(() => false);

  // Le site annonce la dernière version de l'application dans chaque réponse : mise à jour immédiate si elle est plus récente
  ses.webRequest.onHeadersReceived({ urls: [`${site.origin()}/*`] }, (details, cb) => {
    const h = details.responseHeaders || {};
    const key = Object.keys(h).find((k) => k.toLowerCase() === 'x-moviz-desktop-latest');
    if (key && h[key] && h[key][0]) updater.hint(String(h[key][0]).trim());
    cb({});
  });

  // Fichier téléchargé « classiquement » (lien de téléchargement du site) : boîte d'enregistrement du système
  ses.on('will-download', (_e, item) => item.once('done', (_ev, state) => {
    if (state === 'completed' && Notification.isSupported()) {
      new Notification({ title: 'Téléchargement terminé', body: path.basename(item.getSavePath()), icon: ICON }).show();
    }
  }));
}

// --- Fenêtres ----------------------------------------------------------------------------------------------------------
function createSplash() {
  splash = new BrowserWindow({
    width: 380, height: 420, frame: false, transparent: true, resizable: false, movable: true, center: true, show: false,
    skipTaskbar: false, title: 'Moviz', icon: ICON, backgroundColor: '#00000000', hasShadow: true,
    // Le son d'ouverture (balise <audio autoplay>) doit pouvoir partir sans clic de l'utilisateur.
    webPreferences: { sandbox: true, contextIsolation: true, devTools: false, autoplayPolicy: 'no-user-gesture-required' },
  });
  splash.webContents.setAudioMuted(!settings.get('startupSound'));
  splash.loadFile(UI('splash.html'));
  splash.once('ready-to-show', () => { if (splash) { splashAt = Date.now(); splash.show(); } });
  splash.on('closed', () => { splash = null; });
}

function visibleBounds(b) {
  if (!b || !b.width || !b.height) return null;
  const onScreen = screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    return b.x < a.x + a.width - 80 && b.x + b.width > a.x + 80 && b.y >= a.y - 10 && b.y < a.y + a.height - 60;
  });
  return onScreen ? b : null;
}

function createWindow() {
  const saved = visibleBounds(settings.get('bounds'));
  const work = screen.getPrimaryDisplay().workAreaSize;
  win = new BaseWindow({
    width: saved ? saved.width : Math.min(1440, Math.round(work.width * 0.86)),
    height: saved ? saved.height : Math.min(900, Math.round(work.height * 0.88)),
    x: saved ? saved.x : undefined,
    y: saved ? saved.y : undefined,
    minWidth: 920, minHeight: 580, show: false, title: 'Moviz', icon: ICON, backgroundColor: '#04050a',
    frame: isMac, titleBarStyle: isMac ? 'hiddenInset' : undefined, trafficLightPosition: isMac ? { x: 14, y: 13 } : undefined,
  });

  titleView = new WebContentsView({
    webPreferences: { preload: path.join(__dirname, 'preload-chrome.js'), sandbox: true, contextIsolation: true, devTools: !app.isPackaged },
  });
  titleView.setBackgroundColor('#04050a');
  titleView.webContents.loadFile(UI('titlebar.html'));

  siteView = new WebContentsView({
    webPreferences: {
      partition: PARTITION, preload: path.join(__dirname, 'preload-site.js'), sandbox: true, contextIsolation: true,
      spellcheck: false, devTools: !app.isPackaged || Boolean(process.env.MOVIZ_DEVTOOLS), backgroundThrottling: true, autoplayPolicy: 'no-user-gesture-required',
    },
  });
  siteView.setBackgroundColor('#04050a');
  win.contentView.addChildView(siteView);
  win.contentView.addChildView(titleView);

  layout();
  win.on('resize', layout);
  win.on('maximize', () => { layout(); pushChrome({ maximized: true }); });
  win.on('unmaximize', () => { layout(); pushChrome({ maximized: false }); });
  win.on('enter-full-screen', () => { layout(); pushChrome({ fullscreen: true }); });
  win.on('leave-full-screen', () => {
    if (htmlFullscreen) { htmlFullscreen = false; fullscreenByHtml = false; siteView.webContents.executeJavaScript('document.fullscreenElement && document.exitFullscreen()', true).catch(() => {}); }
    layout(); pushChrome({ fullscreen: false });
  });
  win.on('focus', () => { pushChrome({ focused: true }); updater.onFocus(); siteView.webContents.focus(); });
  win.on('blur', () => pushChrome({ focused: false }));
  win.on('show', () => presence.setVisible(true));
  win.on('hide', () => presence.setVisible(false));
  win.on('minimize', () => presence.setVisible(false));
  win.on('restore', () => presence.setVisible(true));
  win.on('app-command', (_e, cmd) => {
    const h = siteView.webContents.navigationHistory;
    if (cmd === 'browser-backward' && h.canGoBack()) h.goBack();
    if (cmd === 'browser-forward' && h.canGoForward()) h.goForward();
  });
  win.on('close', (e) => {
    saveBounds();
    if (quitting) return;
    if (isMac || settings.get('closeToTray')) {
      e.preventDefault();
      if (win.isFullScreen()) { win.once('leave-full-screen', () => win.hide()); win.setFullScreen(false); } else win.hide();
      if (!isMac && !trayHintShown && tray) {
        trayHintShown = true;
        tray.displayBalloon && tray.displayBalloon({ title: 'Moviz est toujours ouvert', content: 'Les téléchargements et la Rich Presence continuent. Clic sur l\'icône pour revenir.', iconType: 'info' });
      }
    }
  });
  win.on('closed', () => { win = null; });

  wireSiteView();
  if (saved && settings.get('maximized')) win.maximize();
}

function layout() {
  if (!win) return;
  const { width, height } = win.getContentBounds();
  const bar = htmlFullscreen ? 0 : TB_H;
  titleView.setVisible(!htmlFullscreen);
  titleView.setBounds({ x: 0, y: 0, width, height: TB_H });
  siteView.setBounds({ x: 0, y: bar, width, height: Math.max(0, height - bar) });
}

function saveBounds() {
  if (!win || win.isDestroyed()) return;
  settings.set('maximized', win.isMaximized());
  if (!win.isMaximized() && !win.isFullScreen() && !win.isMinimized()) settings.set('bounds', win.getBounds());
}

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

let shown = false;
let revealTimer = null;
const SPLASH_MIN = 2500;   // à chaque ouverture, l'animation de démarrage reste au moins 2,5 s : la durée du son d'ouverture
const SPLASH_SOUND = 2600; // durée du son (2,5 s) + une petite marge, si l'écran doit disparaître avant la fin
function revealMain(hidden = false) {
  if (shown || !win) return;
  if (!hidden && splash) {
    const wait = SPLASH_MIN - (Date.now() - (splashAt || Date.now()));
    if (wait > 50) {
      if (!revealTimer) revealTimer = setTimeout(() => { revealTimer = null; revealMain(hidden); }, wait);
      return;
    }
  }
  shown = true;
  revealedAt = Date.now();
  if (hidden) {
    if (!settings.get('closeToTray')) { win.showInactive(); win.minimize(); }
  } else {
    win.show();
    win.focus();
  }
  // L'écran de démarrage disparaît tout de suite, mais reste ouvert (caché) jusqu'à la fin du son d'ouverture.
  if (splash) {
    const soundLeft = settings.get('startupSound') && splashAt ? SPLASH_SOUND - (Date.now() - splashAt) : 0;
    setTimeout(() => {
      if (!splash) return;
      splash.hide();
      setTimeout(() => splash && splash.close(), Math.max(0, soundLeft - 150));
    }, 150);
  }
}

// --- Le site dans la fenêtre ---------------------------------------------------------------------------------------------
function isOfflinePage(url) {
  try {
    const u = new URL(url);
    return site.isSite(url) && /^\/offline\/?$/.test(u.pathname);
  } catch {
    return false;
  }
}

function wireSiteView() {
  const wc = siteView.webContents;

  const guard = (e, url) => {
    if (isOfflinePage(url)) { e.preventDefault(); wc.loadURL(OFFLINE_URL); return; }
    if (site.isAllowedInApp(url)) return;
    e.preventDefault();
    if (site.isExternalSafe(url)) shell.openExternal(url);
  };
  wc.on('will-navigate', guard);
  wc.on('will-redirect', guard);
  wc.setWindowOpenHandler(({ url }) => {
    if (isOfflinePage(url)) wc.loadURL(OFFLINE_URL);
    else if (site.isSite(url)) wc.loadURL(url);
    else if (site.isExternalSafe(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  wc.on('did-start-loading', () => pushChrome({ loading: true }));
  wc.on('did-stop-loading', () => { pushChrome({ loading: false }); navState(); });
  wc.on('page-title-updated', (_e, title) => { pushChrome({ title }); trackPage(); });
  wc.on('did-navigate', (_e, url) => {
    navState();
    if (site.isSite(url) && !isOfflinePage(url)) settings.set('lastUrl', url);
    const zoom = Number(settings.get('zoom')) || 0;
    if (wc.getZoomLevel() !== zoom) wc.setZoomLevel(zoom);
  });
  wc.on('did-navigate-in-page', (_e, url, isMain) => {
    if (!isMain) return;
    navState();
    if (site.isSite(url)) settings.set('lastUrl', url);
    syncAccent();
    trackPage();
  });
  wc.on('did-finish-load', () => {
    trackPage(200);
    revealMain(process.argv.includes('--hidden'));
    syncAccent();
    if (site.isSite(wc.getURL())) shellPage.refresh();
  });
  wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3 || String(url).startsWith('moviz-app://')) return;
    wc.loadURL(`moviz-app://ui/error.html?u=${encodeURIComponent(url)}&c=${code}`);
    revealMain(process.argv.includes('--hidden'));
  });
  wc.on('render-process-gone', (_e, d) => {
    if (d.reason === 'clean-exit') return;
    setTimeout(() => { if (siteView && !wc.isDestroyed()) wc.reload(); }, 800);
  });

  // Plein écran du lecteur : la barre de titre disparaît
  wc.on('enter-html-full-screen', () => {
    htmlFullscreen = true;
    if (!win.isFullScreen()) { fullscreenByHtml = true; win.setFullScreen(true); }
    layout();
  });
  wc.on('leave-html-full-screen', () => {
    htmlFullscreen = false;
    if (fullscreenByHtml && win.isFullScreen()) win.setFullScreen(false);
    fullscreenByHtml = false;
    layout();
  });

  // Lecture : l'écran ne se met pas en veille, la Rich Presence suit en direct
  wc.on('media-started-playing', () => {
    if (blocker < 0) blocker = powerSaveBlocker.start('prevent-display-sleep');
    presence.setMediaPlaying(true);
    setTimeout(trackOfflineMedia, 300);
  });
  wc.on('media-paused', () => {
    if (blocker >= 0) { powerSaveBlocker.stop(blocker); blocker = -1; }
    presence.setMediaPlaying(false);
    setTimeout(trackOfflineMedia, 300);
  });

  wc.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    const mod = isMac ? input.meta : input.control;
    const k = input.key;
    const h = wc.navigationHistory;
    let done = true;
    if (k === 'F5' || (mod && !input.shift && k.toLowerCase() === 'r')) wc.reload();
    else if ((mod && input.shift && k.toLowerCase() === 'r') || (input.control && k === 'F5')) wc.reloadIgnoringCache();
    else if ((input.alt && k === 'ArrowLeft') || (isMac && input.meta && k === '[')) { if (h.canGoBack()) h.goBack(); }
    else if ((input.alt && k === 'ArrowRight') || (isMac && input.meta && k === ']')) { if (h.canGoForward()) h.goForward(); }
    else if (k === 'F11' || (isMac && input.meta && input.control && k.toLowerCase() === 'f')) win.setFullScreen(!win.isFullScreen());
    else if (mod && k.toLowerCase() === 'j') openDownloads();
    else if (mod && (k === '=' || k === '+')) zoom(1);
    else if (mod && k === '-') zoom(-1);
    else if (mod && k === '0') zoom(0, true);
    else if (k === 'Escape' && win.isFullScreen() && !htmlFullscreen) win.setFullScreen(false);
    else if ((k === 'F12' || (mod && input.shift && k.toLowerCase() === 'i')) && (!app.isPackaged || process.env.MOVIZ_DEVTOOLS)) wc.toggleDevTools();
    else done = false;
    if (done) e.preventDefault();
  });

  wc.on('context-menu', (_e, p) => {
    const items = [];
    if (p.isEditable) {
      items.push({ role: 'undo', label: 'Annuler', enabled: p.editFlags.canUndo }, { type: 'separator' },
        { role: 'cut', label: 'Couper', enabled: p.editFlags.canCut }, { role: 'copy', label: 'Copier', enabled: p.editFlags.canCopy },
        { role: 'paste', label: 'Coller', enabled: p.editFlags.canPaste }, { role: 'selectAll', label: 'Tout sélectionner' });
    } else if (p.selectionText && p.selectionText.trim()) {
      items.push({ role: 'copy', label: 'Copier' });
    }
    if (p.linkURL && /^https?:/.test(p.linkURL)) {
      if (items.length) items.push({ type: 'separator' });
      items.push(
        { label: 'Copier l\'adresse du lien', click: () => require('electron').clipboard.writeText(p.linkURL) },
        { label: 'Ouvrir dans le navigateur', click: () => shell.openExternal(p.linkURL) },
      );
    }
    if (!items.length) {
      const h = wc.navigationHistory;
      items.push(
        { label: 'Précédent', enabled: h.canGoBack(), click: () => h.goBack() },
        { label: 'Suivant', enabled: h.canGoForward(), click: () => h.goForward() },
        { label: 'Actualiser', click: () => wc.reload() },
        { type: 'separator' },
        { label: 'Mes téléchargements', click: openDownloads },
      );
      if (site.isSite(wc.getURL())) items.push({ label: 'Ouvrir cette page dans le navigateur', click: () => shell.openExternal(wc.getURL()) });
    }
    Menu.buildFromTemplate(items).popup({ window: win });
  });
}

// --- Rich Presence : page ouverte et lecture hors ligne -------------------------------------------------------------------
const PAGE_JS = `(() => {
  const q = (s) => document.querySelector(s);
  const poster = q('.detail__poster');
  return {
    url: location.href, title: document.title, h1: q('h1') ? q('h1').textContent : '',
    ogTitle: (q('meta[property="og:title"]') || {}).content || '', ogImage: (q('meta[property="og:image"]') || {}).content || '',
    poster: poster ? (poster.currentSrc || poster.src) : '', q: new URLSearchParams(location.search).get('q') || '',
    offCount: document.querySelectorAll('#off-list > *').length,
  };
})()`;
const MEDIA_JS = `(() => {
  const v = document.getElementById('off-video');
  const open = v && !document.getElementById('off-player').hidden && v.currentSrc;
  if (!open) return null;
  return { title: (document.getElementById('off-title') || {}).textContent || '', subtitle: '', position: v.currentTime || 0, duration: v.duration || 0, playing: !v.paused && !v.ended };
})()`;
let pageTimer = null;
let mediaTimer = null;

function isAppPage(url) { return site.isSite(url) || String(url).startsWith('moviz-app://offline/'); }

function trackPage(delay = 400) {
  clearTimeout(pageTimer);
  pageTimer = setTimeout(() => {
    const wc = siteView && siteView.webContents;
    if (!wc || wc.isDestroyed()) return;
    if (!isAppPage(wc.getURL())) { presence.setPage(null); return; }
    wc.executeJavaScript(PAGE_JS, true).then((info) => presence.setPage(info)).catch(() => {});
    trackOfflineMedia();
  }, delay);
}

/** Lecture dans la page des téléchargements : position relue toutes les 5 s (avance rapide, pause, fermeture). */
function trackOfflineMedia() {
  clearTimeout(mediaTimer);
  const wc = siteView && siteView.webContents;
  if (!wc || wc.isDestroyed() || !wc.getURL().startsWith('moviz-app://offline/')) { presence.setOfflineMedia(null); return; }
  wc.executeJavaScript(MEDIA_JS, true).then((m) => {
    presence.setOfflineMedia(m && m.duration ? m : null);
    if (m) mediaTimer = setTimeout(trackOfflineMedia, 5000);
  }).catch(() => presence.setOfflineMedia(null));
}

function navState() {
  if (!siteView) return;
  const h = siteView.webContents.navigationHistory;
  pushChrome({ canBack: h.canGoBack(), canForward: h.canGoForward(), title: siteView.webContents.getTitle() });
}

function syncAccent() {
  const wc = siteView && siteView.webContents;
  if (!wc || !(site.isSite(wc.getURL()) || wc.getURL().startsWith('moviz-app://'))) return;
  wc.executeJavaScript("getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()", true)
    .then((c) => { if (/^#[0-9a-f]{3,8}$|^rgb/i.test(String(c))) pushChrome({ accent: String(c) }); })
    .catch(() => {});
}

function zoom(step, reset = false) {
  const wc = siteView.webContents;
  const level = reset ? 0 : Math.max(-3, Math.min(4, wc.getZoomLevel() + step * 0.5));
  wc.setZoomLevel(level);
  settings.set('zoom', level);
}

function openDownloads() {
  if (!siteView) return;
  siteView.webContents.loadURL(OFFLINE_URL);
  showWindow();
}

function startUrl() {
  if (pendingLink) {
    const u = site.fromDeepLink(pendingLink);
    pendingLink = null;
    if (u) return u;
  }
  if (!net.isOnline() && store.list().some((i) => i.status === 'done')) return OFFLINE_URL;
  const last = settings.get('lastUrl');
  if (last && site.isSite(last) && !/\/(logout|login|register)/.test(last)) return last;
  return site.page('/');
}

// --- Barre de titre ---------------------------------------------------------------------------------------------------
function pushChrome(patch) {
  Object.assign(chromeState, patch);
  if (titleView && !titleView.webContents.isDestroyed()) titleView.webContents.send('chrome:state', patch);
}

ipcMain.on('chrome:ready', (e) => { if (titleView && e.sender === titleView.webContents) e.sender.send('chrome:state', chromeState); });

ipcMain.on('chrome:action', (e, action, data) => {
  if (!titleView || e.sender !== titleView.webContents || !win) return;
  const wc = siteView.webContents;
  const h = wc.navigationHistory;
  const at = data && Number.isFinite(data.x) ? { x: data.x, y: data.y + 4 } : {};
  switch (action) {
    case 'back': if (h.canGoBack()) h.goBack(); break;
    case 'forward': if (h.canGoForward()) h.goForward(); break;
    case 'reload': wc.reload(); break;
    case 'home': wc.loadURL(site.page('/')); break;
    case 'downloads': openDownloads(); break;
    case 'menu': appMenu().popup({ window: win, ...at }); break;
    case 'presence': presenceMenu().popup({ window: win, ...at }); break;
    case 'update': updater.install(); break;
    case 'minimize': win.minimize(); break;
    case 'maximize': if (win.isMaximized()) win.unmaximize(); else win.maximize(); break;
    case 'close': win.close(); break;
    default: break;
  }
});

function presenceMenu() {
  const p = presence.status;
  const items = [
    { label: `Rich Presence : ${p.label}`, enabled: false },
  ];
  if (p.user) items.push({ label: `Discord : ${p.user}`, enabled: false });
  items.push({ type: 'separator' });
  if (p.state === 'unlinked' || p.state === 'disabled') {
    items.push({ label: p.state === 'unlinked' ? 'Lier mon compte Discord…' : 'Activer la présence sur mon compte…', click: () => siteView.webContents.loadURL(p.linkUrl && site.isSite(p.linkUrl) ? p.linkUrl : site.page('/account/discord')) });
  }
  if (p.state === 'signed-out') items.push({ label: 'Me connecter', click: () => siteView.webContents.loadURL(site.page('/login')) });
  if (p.state === 'no-discord') items.push({ label: 'Discord doit être ouvert sur cet ordinateur', enabled: false });
  items.push(
    { label: 'Afficher mon activité sur Discord', type: 'checkbox', checked: Boolean(settings.get('presence')), click: (mi) => { settings.set('presence', mi.checked); presence.refresh(); } },
    { label: 'Réglages Discord du compte', click: () => siteView.webContents.loadURL(site.page('/account/discord')) },
  );
  return Menu.buildFromTemplate(items);
}

function appMenu() {
  const login = app.getLoginItemSettings();
  return Menu.buildFromTemplate([
    { label: `Moviz ${app.getVersion()}`, enabled: false },
    { type: 'separator' },
    { label: 'Mes téléchargements', accelerator: 'CmdOrCtrl+J', click: openDownloads },
    { label: 'Rich Presence Discord', type: 'checkbox', checked: Boolean(settings.get('presence')), click: (mi) => { settings.set('presence', mi.checked); presence.refresh(); } },
    { type: 'separator' },
    {
      label: 'Lancer au démarrage de l\'ordinateur', type: 'checkbox', checked: Boolean(login.openAtLogin),
      click: (mi) => { app.setLoginItemSettings({ openAtLogin: mi.checked, args: ['--hidden'] }); settings.set('openAtLogin', mi.checked); },
    },
    { label: "Son d'ouverture", type: 'checkbox', checked: Boolean(settings.get('startupSound')), click: (mi) => settings.set('startupSound', mi.checked) },
    ...(isMac ? [] : [{ label: 'Fermer dans la zone de notification', type: 'checkbox', checked: Boolean(settings.get('closeToTray')), click: (mi) => settings.set('closeToTray', mi.checked) }]),
    {
      label: 'Affichage',
      submenu: [
        { label: 'Agrandir', accelerator: 'CmdOrCtrl+=', click: () => zoom(1) },
        { label: 'Réduire', accelerator: 'CmdOrCtrl+-', click: () => zoom(-1) },
        { label: 'Taille réelle', accelerator: 'CmdOrCtrl+0', click: () => zoom(0, true) },
        { type: 'separator' },
        { label: 'Plein écran', accelerator: isMac ? 'Ctrl+Cmd+F' : 'F11', click: () => win.setFullScreen(!win.isFullScreen()) },
      ],
    },
    { type: 'separator' },
    { label: updaterLabel(), enabled: !['downloading', 'checking'].includes(updater.state.state), click: checkUpdatesNow },
    { label: 'Vider le cache et recharger', click: () => ses.clearCache().then(() => siteView.webContents.reloadIgnoringCache()) },
    { label: 'Ouvrir le site dans le navigateur', click: () => shell.openExternal(site.isSite(siteView.webContents.getURL()) ? siteView.webContents.getURL() : site.page('/')) },
    { label: 'À propos de Moviz', click: about },
    { type: 'separator' },
    { label: 'Quitter Moviz', accelerator: isMac ? 'Cmd+Q' : undefined, click: () => { quitting = true; app.quit(); } },
  ]);
}

function updaterLabel() {
  const s = updater.state;
  if (s.state === 'ready') return `Redémarrer pour installer la version ${s.version}`;
  if (s.state === 'downloading') return `Mise à jour en cours (${s.percent || 0} %)`;
  if (s.state === 'manual') return `Télécharger la version ${s.version}`;
  if (s.state === 'checking') return 'Recherche de mises à jour…';
  return 'Rechercher des mises à jour';
}

function checkUpdatesNow() {
  const s = updater.state.state;
  if (s === 'ready' || s === 'manual') { updater.install(); return; }
  if (s === 'dev') {
    dialog.showMessageBox(win, { type: 'info', title: 'Moviz', message: 'Version de développement', detail: 'Les mises à jour automatiques ne fonctionnent que dans l\'application installée.' });
    return;
  }
  const once = (st) => {
    if (st.state === 'checking') return;
    updater.off('state', once);
    if (st.state === 'idle') dialog.showMessageBox(win, { type: 'info', title: 'Moviz', message: 'Moviz est à jour', detail: `Version ${app.getVersion()}.` });
    else if (st.state === 'error') dialog.showMessageBox(win, { type: 'warning', title: 'Moviz', message: 'Vérification impossible', detail: st.error || 'Réessaie plus tard.' });
  };
  updater.on('state', once);
  updater.check(true);
}

function about() {
  dialog.showMessageBox(win, {
    type: 'none', icon: nativeImage.createFromPath(ICON).resize({ width: 64 }), title: 'À propos de Moviz', message: `Moviz ${app.getVersion()}`,
    detail: `Application de bureau du site ${new URL(site.origin()).host}.\n\nRich Presence Discord intégrée, téléchargements chiffrés lisibles hors ligne et mises à jour automatiques.\n\nElectron ${process.versions.electron} · Chromium ${process.versions.chrome}`,
    buttons: ['Fermer'],
  });
}

// --- Zone de notification -------------------------------------------------------------------------------------------
function createTray() {
  const img = nativeImage.createFromPath(ICON).resize({ width: isMac ? 18 : 16, height: isMac ? 18 : 16 });
  tray = new Tray(img);
  tray.setToolTip('Moviz');
  const menu = () => Menu.buildFromTemplate([
    { label: 'Ouvrir Moviz', click: showWindow },
    { label: 'Mes téléchargements', click: openDownloads },
    { type: 'separator' },
    { label: `Rich Presence : ${presence.status.label}`, enabled: false },
    { label: 'Afficher mon activité sur Discord', type: 'checkbox', checked: Boolean(settings.get('presence')), click: (mi) => { settings.set('presence', mi.checked); presence.refresh(); } },
    { type: 'separator' },
    { label: updaterLabel(), enabled: !['downloading', 'checking'].includes(updater.state.state), click: checkUpdatesNow },
    { label: 'Quitter Moviz', click: () => { quitting = true; app.quit(); } },
  ]);
  tray.on('click', () => { if (isMac) tray.popUpContextMenu(menu()); else showWindow(); });
  tray.on('right-click', () => tray.popUpContextMenu(menu()));
}

// --- Téléchargements -------------------------------------------------------------------------------------------------
const fmtSpeed = (b) => (b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1).replace('.', ',')} Mo/s` : `${Math.round(b / 1024)} Ko/s`);
function downloadsSummary() {
  const items = store.list();
  const busy = items.filter((i) => ['downloading', 'queued'].includes(i.status));
  const cur = items.find((i) => i.status === 'downloading') || busy[0];
  const summary = { active: busy.length, percent: cur ? cur.percent : 0, label: cur ? cur.title + (cur.subtitle ? ` — ${cur.subtitle}` : '') : '', speed: cur && cur.speed ? fmtSpeed(cur.speed) : '' };
  pushChrome({ downloads: summary });
  if (win && !win.isDestroyed()) win.setProgressBar(cur ? Math.max(0.01, (cur.percent || 0) / 100) : -1);
  if (tray) tray.setToolTip(cur ? `Moviz — ${summary.label} : ${Math.floor(summary.percent)} %` : 'Moviz');
}

function wireStore() {
  let t = null;
  store.on('change', (id) => {
    if (siteView && !siteView.webContents.isDestroyed()) siteView.webContents.send('moviz:offline-change', id);
    if (!t) t = setTimeout(() => { t = null; downloadsSummary(); }, 300);
  });
  store.on('completed', (it) => {
    if (!Notification.isSupported()) return;
    const n = new Notification({ title: 'Téléchargement terminé', body: `${it.title}${it.subtitle ? ` — ${it.subtitle}` : ''} est prêt à être regardé hors ligne.`, icon: ICON });
    n.on('click', openDownloads);
    n.show();
  });
  store.on('failed', (it) => {
    if (!Notification.isSupported() || (win && win.isFocused())) return;
    new Notification({ title: 'Téléchargement interrompu', body: `${it.title} : ${it.error}`, icon: ICON }).show();
  });
}

const OFFLINE_CALLS = new Set(['start', 'pause', 'remove', 'get', 'list', 'estimate', 'setPosition']);
ipcMain.handle('moviz:offline', async (e, name, ...args) => {
  const from = e.senderFrame ? e.senderFrame.url : '';
  if (!OFFLINE_CALLS.has(name) || !(site.isSite(from) || from.startsWith('moviz-app://offline/'))) throw new Error('Refusé');
  if (!store) throw new Error('Pas prêt');
  return store[name](...args);
});
ipcMain.on('moviz:info', (e) => { e.returnValue = { version: app.getVersion(), platform: process.platform, site: site.origin() }; });
ipcMain.on('moviz:open-downloads', (e) => { if (siteView && e.sender === siteView.webContents) openDownloads(); });

// --- Démarrage ------------------------------------------------------------------------------------------------------
async function boot() {
  if (isMac) {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: 'appMenu', label: 'Moviz' },
      { role: 'editMenu', label: 'Édition' },
      { label: 'Présentation', submenu: [{ role: 'reload', label: 'Actualiser' }, { role: 'togglefullscreen', label: 'Plein écran' }] },
      { role: 'windowMenu', label: 'Fenêtre' },
    ]));
  } else {
    Menu.setApplicationMenu(null);
  }

  app.on('web-contents-created', (_e, contents) => {
    contents.on('will-attach-webview', (ev) => ev.preventDefault());
  });

  setupSession();
  const hidden = process.argv.includes('--hidden');
  if (!hidden) createSplash();
  await store.init().catch(() => {});
  wireStore();
  createWindow();
  createTray();
  siteView.webContents.loadURL(startUrl());
  setTimeout(() => revealMain(hidden), 12000); // site très lent : la fenêtre s'ouvre quand même

  presence.on('status', (s) => pushChrome({ presence: s }));
  pushChrome({ presence: presence.status, maximized: win.isMaximized(), focused: true });
  presence.begin();

  updater.on('state', (s) => pushChrome({ update: s }));
  updater.on('before-install', () => { quitting = true; store.shutdown(); settings.flush(); });
  updater.init();
  downloadsSummary();
  shellPage.refresh(true);
  if (!app.isPackaged && process.env.MOVIZ_SELFTEST) selfTest(process.env.MOVIZ_SELFTEST);
}

/** Développement seulement : captures d'écran de la fenêtre (site, page des téléchargements, page d'erreur) puis fermeture. */
async function selfTest(dir) {
  const fs = require('node:fs');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const shot = async (name) => {
    const [a, b] = await Promise.all([titleView.webContents.capturePage(), siteView.webContents.capturePage()]);
    fs.writeFileSync(path.join(dir, `${name}-bar.png`), a.toPNG());
    fs.writeFileSync(path.join(dir, `${name}.png`), b.toPNG());
  };
  const log = (...m) => fs.appendFileSync(path.join(dir, 'log.txt'), m.join(' ') + '\n');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'log.txt'), '');
  // Écran de démarrage et son d'ouverture : état toutes les 300 ms (v = visible, s = son audible, x = fermé).
  const t0 = Date.now();
  const marks = [];
  for (let i = 0; i < 12; i++) {
    marks.push(`${Date.now() - t0}:${splash ? (splash.isVisible() ? 'v' : '-') + (splash.webContents.isCurrentlyAudible() ? 's' : '') : 'x'}`);
    await wait(300);
  }
  log('splash-etat', marks.join(' '));
  await wait(9000 - (Date.now() - t0));
  log('splash', splashAt ? `${revealedAt - splashAt} ms` : 'absent');
  log('url', siteView.webContents.getURL(), 'title', siteView.webContents.getTitle());
  log('ua', siteView.webContents.getUserAgent());
  log('presence', JSON.stringify(presence.status));
  log('update', JSON.stringify(updater.state));
  log('bridge', await siteView.webContents.executeJavaScript('JSON.stringify({d: !!window.movizDesktop, v: window.movizDesktop && window.movizDesktop.version})').catch((e) => e.message));
  const fake = { ok: true, mode: 'full', site: 'Moviz', logo: 'https://example.invalid/logo.png', active: false };
  log('presence page', JSON.stringify((presence.pick(fake) || {}).activity));
  log('presence discrète', JSON.stringify((presence.pick({ ...fake, mode: 'private' }) || {}).activity));
  await shot('1-site');
  openDownloads();
  await wait(4000);
  log('offline url', siteView.webContents.getURL());
  log('offline bridge', await siteView.webContents.executeJavaScript('JSON.stringify({d: !!window.movizDesktop, native: !!(window.MovizOffline && window.MovizOffline.native), list: document.querySelectorAll(".offline__list > *").length, empty: !document.getElementById("off-empty").hidden})').catch((e) => e.message));
  log('shell cache', fs.existsSync(path.join(app.getPath('userData'), 'offline-page', 'index.html')));
  await shot('2-offline');
  siteView.webContents.loadURL('moviz-app://ui/error.html?u=' + encodeURIComponent(site.page('/')) + '&c=-106');
  await wait(2500);
  await shot('3-error');
  if (process.env.MOVIZ_SELFTEST_VIDEO) await selfTestOffline(process.env.MOVIZ_SELFTEST_VIDEO, { log, shot, wait });
  quitting = true;
  app.quit();
}

/** Développement : téléchargement chiffré d'une vidéo servie en local, vérification du fichier et lecture dans la page locale. */
async function selfTestOffline(file, { log, shot, wait }) {
  const http = require('node:http');
  const fs = require('node:fs');
  const crypto = require('node:crypto');
  const size = fs.statSync(file).size;
  let requests = 0;
  let maxParallel = 0;
  let open = 0;
  const server = http.createServer((req, res) => {
    requests++;
    open++; maxParallel = Math.max(maxParallel, open);
    res.on('close', () => { open--; });
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (!m) { res.writeHead(200, { 'Content-Length': size, 'Content-Type': 'video/mp4' }); fs.createReadStream(file).pipe(res); return; }
    const start = Number(m[1]);
    const end = m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
    res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1, 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes' });
    fs.createReadStream(file, { start, end }).pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const local = `http://127.0.0.1:${server.address().port}/v/test.mp4`;
  const isSite = site.isSite;
  site.isSite = (u) => String(u).startsWith(local) || isSite(u);
  const id = 'selftest';
  await store.remove(id).catch(() => {});
  const t0 = Date.now();
  await store.start({ id, src: local, title: 'Vidéo de test', subtitle: 'Auto-test', poster: '' });
  while (store.get(id) && !['done', 'error'].includes(store.get(id).status) && Date.now() - t0 < 60000) await wait(300);
  const it = store.get(id);
  log('download', it.status, it.error || '', `${((Date.now() - t0) / 1000).toFixed(1)} s`, `${requests} requêtes`, `${maxParallel} en parallèle`);
  const raw = fs.readFileSync(store.dataFile(id));
  const plain = fs.readFileSync(file);
  log('chiffré sur le disque', raw.length === plain.length, !raw.subarray(0, 64).includes(Buffer.from('ftyp')), !raw.equals(plain));
  const res = await store.serve(new Request(`moviz-media://video/${id}`, { headers: { Range: 'bytes=1000000-' } }));
  const got = Buffer.from(await res.arrayBuffer());
  log('déchiffrement plage', res.status, crypto.createHash('sha1').update(got).digest('hex') === crypto.createHash('sha1').update(plain.subarray(1000000)).digest('hex'));
  // Lecture dans la page locale (version livrée avec l'application)
  fs.rmSync(path.join(app.getPath('userData'), 'offline-page'), { recursive: true, force: true });
  shellPage.lastRefresh = Date.now();
  openDownloads();
  await wait(2500);
  log('page locale', await siteView.webContents.executeJavaScript('JSON.stringify({native: !!(window.MovizOffline && window.MovizOffline.native), cards: document.querySelectorAll("#off-list > *").length})').catch((e) => e.message));
  await shot('4-offline-list');
  const play = await siteView.webContents.executeJavaScript(`new Promise((ok) => {
    const v = document.getElementById('off-video');
    const b = document.querySelector('#off-list [data-play], #off-list button');
    if (b) b.click();
    setTimeout(() => {
      v.muted = true;
      v.play().catch(() => {});
      v.currentTime = Math.min(10, (v.duration || 20) / 2);
      setTimeout(() => ok(JSON.stringify({ src: v.currentSrc, duration: v.duration, time: v.currentTime, ready: v.readyState, error: v.error && v.error.code, open: !document.getElementById('off-player').hidden })), 2500);
    }, 1500);
  })`).catch((e) => e.message);
  log('lecture', play);
  await wait(1200);
  log('presence hors ligne', JSON.stringify((presence.pick({ ok: true, mode: 'full', site: 'Moviz', logo: '', active: false }) || {}).activity));
  await shot('5-player');
  site.isSite = isSite;
  await store.remove(id);
  server.close();
}

app.on('activate', () => showWindow());
app.on('before-quit', () => { quitting = true; saveBounds(); });
let presenceCleared = false;
app.on('will-quit', (e) => {
  if (store) store.shutdown();
  settings.flush();
  if (tray) { tray.destroy(); tray = null; }
  if (presenceCleared) return;
  // Efface l'activité Discord avant de quitter (au plus 0,8 s)
  presenceCleared = true;
  if (!presence.ipc.connected) { presence.stop(); return; }
  e.preventDefault();
  Promise.race([presence.stop(), new Promise((r) => setTimeout(r, 800))]).finally(() => app.quit());
});
app.on('window-all-closed', () => { if (!isMac) app.quit(); });
