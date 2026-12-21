'use strict';
/*
 * Pont entre le site (ou la page locale des téléchargements) et l'application : window.movizDesktop.
 * N'expose que des actions limitées ; le processus principal revérifie l'origine de chaque appel.
 */
const { contextBridge, ipcRenderer } = require('electron');

const info = ipcRenderer.sendSync('moviz:info') || {};
const allowed = location.protocol === 'moviz-app:' || (info.site && location.origin === info.site);

if (allowed) {
  const listeners = new Set();
  ipcRenderer.on('moviz:offline-change', (_e, id) => listeners.forEach((fn) => { try { fn(id); } catch { /* écouteur du site */ } }));

  const call = (name, ...args) => ipcRenderer.invoke('moviz:offline', name, ...args);

  contextBridge.exposeInMainWorld('movizDesktop', {
    isDesktop: true,
    version: info.version,
    platform: info.platform,
    offline: {
      start: (spec) => call('start', {
        id: String(spec?.id || ''), src: String(spec?.src || ''), proxy: String(spec?.proxy || ''), title: String(spec?.title || ''),
        subtitle: String(spec?.subtitle || ''), poster: String(spec?.poster || ''), slug: String(spec?.slug || ''),
        titleId: Number(spec?.titleId) || 0, episodeId: Number(spec?.episodeId) || 0, order: Number(spec?.order) || 0,
      }),
      pause: (id) => call('pause', String(id)),
      remove: (id) => call('remove', String(id)),
      get: (id) => call('get', String(id)),
      list: () => call('list'),
      estimate: () => call('estimate'),
      setPosition: (id, position, duration) => call('setPosition', String(id), Number(position) || 0, Number(duration) || 0),
      mediaUrl: (id) => `moviz-media://video/${encodeURIComponent(String(id))}`,
      onChange: (fn) => { if (typeof fn === 'function') listeners.add(fn); },
    },
    openDownloads: () => ipcRenderer.send('moviz:open-downloads'),
  });
}
