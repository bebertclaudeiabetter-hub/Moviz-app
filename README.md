<p align="center">
  <img src="build/icon.png" width="96" alt="Moviz">
</p>

<h1 align="center">Moviz pour Windows et Mac</h1>

<p align="center">
  L'application de bureau officielle de Moviz : le site dans une vraie fenêtre, la Rich Presence Discord intégrée,
  les films téléchargés lisibles sans connexion et les mises à jour automatiques.
</p>

<p align="center">
  <a href="../../releases/latest"><b>⬇ Télécharger la dernière version</b></a>
</p>

---

## Installation

1. Ouvre la page [Releases](../../releases/latest).
2. Télécharge le fichier qui correspond à ton ordinateur :
   - **Windows** : `Moviz-Setup-x.y.z.exe`.
   - **Mac** : `Moviz-x.y.z-universal.dmg` (puces Apple et Intel).
3. Lance-le, puis connecte-toi avec ton compte Moviz.

> **Windows** : l'application n'a pas (encore) de certificat de signature. SmartScreen affiche donc « Windows a protégé
> votre ordinateur ». Clique sur **Informations complémentaires**, puis **Exécuter quand même**.
>
> **Mac** : la première fois, fais un clic droit sur Moviz dans Applications, puis **Ouvrir**.

Ensuite, l'application se met à jour toute seule.

## Pourquoi le code est public

Pour que tu puisses vérifier ce que fait l'application avant de l'installer. Voici, en clair, ce qu'elle fait et ce qu'elle ne fait pas.

| | |
|---|---|
| **Ce qu'elle affiche** | Le site Moviz, en direct ([`src/main.js`](src/main.js)). Elle ne modifie pas ses pages. |
| **À qui elle parle** | Seulement au site Moviz, à son serveur vidéo et, si tu l'as activée, à **l'application Discord de ton ordinateur**, en local ([`src/discord-ipc.js`](src/discord-ipc.js)). Aucun traqueur, aucune publicité, aucun autre serveur. |
| **Ton compte** | La session reste sur ton ordinateur, comme dans un navigateur. L'application ne voit pas ton mot de passe : la connexion se fait sur la page du site. |
| **Rich Presence** | Activée seulement si ton compte Discord est lié sur le site et que la présence y est activée. Le mode « discrète » n'affiche que la catégorie, jamais le titre ([`src/presence.js`](src/presence.js), [`src/browse.js`](src/browse.js)). Tu peux la couper à tout moment avec le bouton Discord de la barre de titre. |
| **Téléchargements** | Enregistrés **chiffrés** (AES-256) dans le dossier de l'application. Ils ne sont lisibles que dans Moviz, sur cet ordinateur ([`src/offline.js`](src/offline.js)). |
| **Mises à jour** | Téléchargées depuis le site Moviz et vérifiées par empreinte SHA-512 avant installation ([`src/updater.js`](src/updater.js)). |
| **Permissions** | Plein écran, notifications et presse-papiers uniquement. Pas de micro, pas de caméra, pas d'accès à tes fichiers. |

## Compiler soi-même

Il faut [Node.js](https://nodejs.org) 20 ou plus.

```bash
npm ci
npm start           # lancer en mode développement
npm run check       # vérifier la syntaxe et le chiffrement
npm run dist:win    # installateur Windows (dans dist/)
npm run dist:mac    # .dmg Mac (à lancer sur un Mac)
```

Les versions publiées dans les Releases sont compilées automatiquement par GitHub à partir de ce code
([`.github/workflows/release.yml`](.github/workflows/release.yml)). Tu peux comparer.

## Structure

```
src/
  main.js            fenêtre, barre de titre, navigation, raccourcis, zone de notification
  presence.js        Rich Presence (état lu sur le site + navigation dans l'application)
  browse.js          page ouverte → texte affiché sur Discord
  discord-ipc.js     dialogue local avec l'application Discord
  offline.js         téléchargements parallèles, chiffrement, lecture locale (moviz-media://)
  offline-shell.js   page « Téléchargements » locale (moviz-app://)
  updater.js         mises à jour automatiques
  preload-*.js       ponts limités entre les pages et l'application
  ui/                barre de titre, écran de démarrage (2,5 s + son d'ouverture), page « pas de connexion »
  offline-bundle/    copie de la page « Téléchargements » du site (secours sans connexion)
build/               icônes, visuels et textes de l'installateur
scripts/             compilation et vérifications ; make-sounds.js fabrique le son d'ouverture (synthèse, aucun fichier externe)
```

Le son d'ouverture (`src/ui/sound/ouverture.wav`) est généré par `node scripts/make-sounds.js` et se coupe dans le
menu de l'application (« Son d'ouverture »).

## Licence

**Tous droits réservés.** Le code est visible pour la transparence, mais il ne peut être ni copié, ni modifié, ni
redistribué. Voir [LICENSE.md](LICENSE.md).
