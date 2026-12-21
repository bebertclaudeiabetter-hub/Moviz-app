'use strict';
/* Réglages de l'application (fichier JSON dans le dossier de données de l'utilisateur). */
const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const pkg = require('../package.json');

const DEFAULTS = {
  site: pkg.moviz.site,        // adresse du site Moviz
  bounds: null,                // position / taille de la fenêtre
  maximized: false,
  presence: true,              // Rich Presence Discord (si le compte Discord est lié sur le site)
  closeToTray: false,          // fermer = réduire dans la zone de notification
  openAtLogin: false,          // lancer au démarrage de l'ordinateur
  zoom: 0,                     // niveau de zoom de la page
  lastUrl: '',                 // dernière page ouverte (reprise au lancement)
  startupSound: true,          // son d'ouverture joué avec l'écran de démarrage
};

let data = null;
const file = () => path.join(app.getPath('userData'), 'settings.json');

function load() {
  if (data) return data;
  try {
    data = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(file(), 'utf8')) };
  } catch {
    data = { ...DEFAULTS };
  }
  // Adresse du site : HTTPS uniquement
  try {
    const u = new URL(data.site);
    if (u.protocol !== 'https:') throw new Error('https');
    data.site = u.origin;
  } catch {
    data.site = DEFAULTS.site;
  }
  return data;
}

let timer = null;
function save() {
  clearTimeout(timer);
  timer = setTimeout(flush, 400);
}

function flush() {
  clearTimeout(timer);
  if (!data) return;
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    const tmp = file() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file());
  } catch { /* disque plein ou protégé : les réglages restent en mémoire */ }
}

module.exports = {
  get: (key) => load()[key],
  set(key, value) {
    load()[key] = value;
    save();
  },
  all: () => ({ ...load() }),
  flush,
};
