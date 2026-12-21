'use strict';
/* Pont des pages internes de l'application (barre de titre, écran de démarrage). */
const { contextBridge, ipcRenderer } = require('electron');

const ACTIONS = new Set([
  'back', 'forward', 'reload', 'home', 'downloads', 'menu', 'presence', 'update', 'minimize', 'maximize', 'close', 'retry',
]);

contextBridge.exposeInMainWorld('movizChrome', {
  platform: process.platform,
  send: (action, data) => { if (ACTIONS.has(action)) ipcRenderer.send('chrome:action', action, data === undefined ? null : data); },
  on: (fn) => { ipcRenderer.on('chrome:state', (_e, state) => fn(state)); ipcRenderer.send('chrome:ready'); },
});
