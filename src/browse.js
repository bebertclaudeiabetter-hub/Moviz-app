'use strict';
/*
 * Rich Presence « navigation » : ce que la personne fait dans l'application quand elle ne regarde rien.
 * L'application connaît la page ouverte (adresse, titre, affiche) : la présence suit chaque page à la seconde près.
 * Mode « discrète » choisi sur le site : seulement la catégorie, jamais le titre, la recherche ou le profil consulté.
 */
const site = require('./site');

const clean = (s, n = 100) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
const stripSite = (t) => clean(String(t || '').replace(/\s*[—|·-]\s*Moviz.*$/i, ''));

/** Page de l'application (adresse + infos lues dans la page) → { details, state, image, url, key } ou null. */
function describe(page, full) {
  if (!page || !page.url) return null;
  let u;
  try { u = new URL(page.url); } catch { return null; }

  if (u.protocol === 'moviz-app:') {
    if (u.hostname !== 'offline') return null;
    const n = Number(page.offCount) || 0;
    return { key: 'offline', details: 'Dans ses téléchargements', state: n ? `${n} vidéo${n > 1 ? 's' : ''} hors ligne` : 'Prépare ses films hors ligne' };
  }
  if (!site.isSite(page.url)) return null;

  const p = u.pathname.replace(/\/+$/, '') || '/';
  const seg = p.split('/').filter(Boolean);
  const name = stripSite(page.ogTitle || page.h1 || page.title);
  const h1 = clean(page.h1, 80);
  const image = full && /^https:\/\//.test(page.poster || page.ogImage || '') ? (page.poster || page.ogImage) : '';
  const link = full ? u.origin + p : '';
  const r = (key, details, state = '', extra = {}) => ({ key, details, state, ...extra });

  switch (seg[0] || '') {
    case '': return r('home', "Sur l'accueil", 'Cherche quoi regarder');
    case 'movies': return r('movies', 'Parcourt les films', full && h1 && h1 !== 'Films' ? h1 : 'Catalogue des films');
    case 'series': return r('series', 'Parcourt les séries', full && h1 && h1 !== 'Séries' ? h1 : 'Catalogue des séries');
    case 'new': return r('new', 'Découvre les nouveautés', 'Derniers ajouts');
    case 'mylist': return r('mylist', 'Consulte sa liste', 'Films et séries à voir');
    case 'search': {
      const q = clean(page.q, 60);
      return r(`search:${full ? q : ''}`, 'Fait une recherche', full && q ? `« ${q} »` : 'Cherche quoi regarder');
    }
    case 'genre': return r(`genre:${seg[1] || ''}`, 'Parcourt un genre', full && h1 ? h1 : '');
    case 'platform': return r(`platform:${seg[1] || ''}`, 'Parcourt une plateforme', full && h1 ? h1 : '');
    case 'title':
      return full && name
        ? r(`title:${seg[1] || ''}`, name, 'Regarde la fiche', { image, url: link, button: 'Voir la fiche' })
        : r('title', 'Regarde une fiche', 'Choisit son prochain film');
    case 'watch':
      return full && name
        ? r(`watch:${seg[1] || ''}`, name, 'Lance la lecture…', { image, url: u.origin + '/title/' + (seg[1] || ''), button: 'Voir la fiche' })
        : r('watch', 'Lance une vidéo', '');
    case 'wishboard': return r('wishboard', 'Sur le Wishboard', 'Propose et vote pour des films');
    case 'ranked': return r('ranked', 'Consulte le classement Ranked', 'Heures de visionnage et rangs');
    case 'party': return r('party', 'Rejoint une séance', 'Regarder à plusieurs');
    case 'swipe': return r('swipe', 'Choisit un film à plusieurs', 'Swipe en groupe');
    case 'friends': return r('friends', 'Avec ses amis', 'Activité et invitations');
    case 'u': {
      const handle = clean(seg[1], 24);
      return r(`u:${full ? handle : ''}`, 'Regarde un profil', full && handle ? `@${handle}` : '');
    }
    case 'me': return r('me', 'Sur son profil', seg[1] === 'edit' ? 'Personnalise son profil' : '');
    case 'stats': return r('stats', 'Consulte ses statistiques', '');
    case 'wrapped': return r('wrapped', 'Regarde son Wrapped', seg[1] ? `Année ${clean(seg[1], 4)}` : '');
    case 'account': return r('account', 'Règle son compte', seg[1] === 'discord' ? 'Discord' : '');
    case 'premium': return r('premium', 'Découvre Premium', '');
    case 'profiles': return r('profiles', 'Choisit un profil', '');
    case 'application': return r('application', "Sur la page de l'application", '');
    case 'admin': return r('admin', 'Gère le site', '');
    case 'login': case 'register': case 'forgot': case 'reset': case 'auth': return null;
    default: return r('other', 'Navigue sur le site', '');
  }
}

/** Vidéo lue hors ligne dans l'application (page des téléchargements). */
function offlineWatch(media, full) {
  if (!media || !media.title) return null;
  return {
    key: `offline-watch:${media.title}`,
    details: full ? clean(media.title, 120) : 'Regarde une vidéo',
    state: `${media.playing ? '' : '⏸ En pause · '}Hors ligne${full && media.subtitle ? ` · ${clean(media.subtitle, 60)}` : ''}`,
    playing: Boolean(media.playing),
    position: Number(media.position) || 0,
    duration: Number(media.duration) || 0,
  };
}

module.exports = { describe, offlineWatch };
