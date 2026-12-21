'use strict';
/* Adresses : site Moviz, liens moviz://, pages autorisées dans l'application. */
const settings = require('./settings');

const origin = () => settings.get('site');

/** Adresse absolue d'une page du site (« /title/dune », « mylist »). */
function page(p = '/') {
  return new URL(String(p || '/').replace(/^\/*/, '/'), origin()).href;
}

function parse(url) {
  try { return new URL(url); } catch { return null; }
}

/** Page du site Moviz ? */
function isSite(url) {
  const u = parse(url);
  return Boolean(u) && u.origin === origin();
}

/**
 * Pages externes autorisées dans la fenêtre : la connexion avec Discord (OAuth) doit se faire dans l'application,
 * sinon le compte Discord serait lié dans le navigateur et pas dans la session de l'application.
 */
const INLINE_HOSTS = new Set(['discord.com', 'www.discord.com', 'ptb.discord.com', 'canary.discord.com']);
function isAllowedInApp(url) {
  const u = parse(url);
  if (!u) return false;
  if (u.origin === origin()) return true;
  if (u.protocol === 'moviz-app:') return true;
  return u.protocol === 'https:' && INLINE_HOSTS.has(u.hostname) && /^\/(oauth2|login|api\/oauth2|register)/.test(u.pathname);
}

/** Liens moviz://title/dune ou moviz://open?u=/mylist → page du site (chemin seulement, jamais une autre adresse). */
function fromDeepLink(link) {
  const u = parse(link);
  if (!u || u.protocol !== 'moviz:') return null;
  let p = u.searchParams.get('u') || `/${u.host}${u.pathname}`;
  if (p === '/open' || p === '/open/' || p === '/') p = '/';
  if (!/^\/[A-Za-z0-9/_\-.%?=&]*$/.test(p) || p.startsWith('//')) return null;
  return page(p);
}

/** Les liens externes ne s'ouvrent dans le navigateur que s'ils sont en http(s) (jamais file:, javascript:, etc.). */
function isExternalSafe(url) {
  const u = parse(url);
  return Boolean(u) && (u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:');
}

module.exports = { origin, page, isSite, isAllowedInApp, fromDeepLink, isExternalSafe };
