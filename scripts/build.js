'use strict';
/*
 * Compilation : copie la page hors ligne du site, puis lance electron-builder.
 * rcedit (icône et informations de Moviz.exe) est pris dans node_modules si disponible, pour compiler sans téléchargement.
 * Usage : node scripts/build.js --win | --mac
 */
const { execSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const APP = path.resolve(__dirname, '..');
const mac = process.argv.includes('--mac');
execSync('node scripts/sync-offline.js', { cwd: APP, stdio: 'inherit' });

const env = { ...process.env };
if (!mac && process.platform === 'win32' && !env.ELECTRON_BUILDER_RCEDIT_PATH) {
  const vendor = path.join(APP, 'node_modules', 'electron-winstaller', 'vendor', 'rcedit.exe');
  if (fs.existsSync(vendor)) {
    const dir = path.join(APP, 'node_modules', '.cache', 'moviz-rcedit');
    fs.mkdirSync(dir, { recursive: true });
    for (const name of ['rcedit-x64.exe', 'rcedit-x86.exe']) fs.copyFileSync(vendor, path.join(dir, name));
    env.ELECTRON_BUILDER_RCEDIT_PATH = dir;
  }
}
const bin = path.join(APP, 'node_modules', '.bin', process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder');
// Electron déjà présent dans node_modules (même version) : pas de nouveau téléchargement pour Windows
const dist = path.join(APP, 'node_modules', 'electron', 'dist');
const local = !mac && process.platform === 'win32' && fs.existsSync(path.join(dist, 'electron.exe')) ? ' -c.electronDist=node_modules/electron/dist' : '';
execSync(`"${bin}" ${mac ? '--mac' : '--win --x64'} --publish never${local}`, { cwd: APP, stdio: 'inherit', env });
