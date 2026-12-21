'use strict';
/*
 * Canal local de Discord (Rich Presence) : connexion à l'application Discord installée sur l'ordinateur.
 * Windows : tube nommé \\?\pipe\discord-ipc-N ; Mac / Linux : socket $TMPDIR/discord-ipc-N.
 * Trame : opcode (int32 LE) + longueur (int32 LE) + JSON. 0 = handshake, 1 = commande, 2 = fermeture, 3 = ping, 4 = pong.
 */
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const OP = { HANDSHAKE: 0, FRAME: 1, CLOSE: 2, PING: 3, PONG: 4 };

function socketPath(i) {
  if (process.platform === 'win32') return `\\\\?\\pipe\\discord-ipc-${i}`;
  const dir = process.env.XDG_RUNTIME_DIR || process.env.TMPDIR || process.env.TMP || process.env.TEMP || '/tmp';
  return path.join(dir.replace(/\/$/, ''), `discord-ipc-${i}`);
}

function tryConnect(p, timeout = 600) {
  return new Promise((resolve) => {
    const sock = net.createConnection(p);
    const done = (ok) => { clearTimeout(t); sock.removeAllListeners('error'); if (!ok) sock.destroy(); resolve(ok ? sock : null); };
    const t = setTimeout(() => done(false), timeout);
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

class DiscordIpc extends EventEmitter {
  constructor() {
    super();
    this.sock = null;
    this.buf = Buffer.alloc(0);
    this.pending = new Map();
    this.user = null;
  }

  get connected() { return Boolean(this.sock); }

  /** Se connecte à Discord (premier canal disponible) et attend « READY ». @returns {Promise<object>} utilisateur Discord */
  async connect(clientId) {
    if (this.sock) return this.user;
    let sock = null;
    for (let i = 0; i < 10 && !sock; i++) sock = await tryConnect(socketPath(i));
    if (!sock) throw Object.assign(new Error('Discord introuvable'), { code: 'NO_DISCORD' });
    this.sock = sock;
    this.buf = Buffer.alloc(0);
    sock.on('data', (chunk) => this.onData(chunk));
    sock.on('close', () => this.onClose());
    sock.on('error', () => {});
    const ready = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(Object.assign(new Error('Discord ne répond pas'), { code: 'TIMEOUT' })), 6000);
      this.once('ready', (u) => { clearTimeout(t); resolve(u); });
      this.once('refused', (m) => { clearTimeout(t); reject(Object.assign(new Error(m || 'Connexion refusée par Discord'), { code: 'REFUSED' })); });
    });
    this.send(OP.HANDSHAKE, { v: 1, client_id: String(clientId) });
    try {
      this.user = await ready;
    } catch (e) {
      this.close();
      throw e;
    }
    return this.user;
  }

  send(op, obj) {
    if (!this.sock) return;
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    const head = Buffer.alloc(8);
    head.writeInt32LE(op, 0);
    head.writeInt32LE(body.length, 4);
    this.sock.write(Buffer.concat([head, body]));
  }

  onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 8) {
      const op = this.buf.readInt32LE(0);
      const len = this.buf.readInt32LE(4);
      if (this.buf.length < 8 + len) return;
      let data = null;
      try { data = JSON.parse(this.buf.subarray(8, 8 + len).toString('utf8')); } catch { /* trame illisible */ }
      this.buf = this.buf.subarray(8 + len);
      this.onFrame(op, data);
    }
  }

  onFrame(op, data) {
    if (op === OP.PING) { this.send(OP.PONG, data); return; }
    if (op === OP.CLOSE) { this.emit('refused', data && data.message); this.close(); return; }
    if (!data) return;
    if (data.evt === 'READY') { this.emit('ready', data.data && data.data.user); return; }
    const p = data.nonce && this.pending.get(data.nonce);
    if (p) {
      this.pending.delete(data.nonce);
      clearTimeout(p.timer);
      if (data.evt === 'ERROR') p.reject(Object.assign(new Error((data.data && data.data.message) || 'Refusé par Discord'), { code: 'REFUSED' }));
      else p.resolve(data.data);
    }
  }

  onClose() {
    const was = Boolean(this.sock);
    this.sock = null;
    this.user = null;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(Object.assign(new Error('Connexion à Discord fermée'), { code: 'CLOSED' })); }
    this.pending.clear();
    if (was) this.emit('closed');
  }

  /** Affiche (ou efface avec null) l'activité sur le profil Discord. */
  setActivity(activity) {
    if (!this.sock) return Promise.reject(Object.assign(new Error('Non connecté à Discord'), { code: 'CLOSED' }));
    const nonce = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(nonce); reject(Object.assign(new Error('Discord ne répond pas'), { code: 'TIMEOUT' })); }, 8000);
      this.pending.set(nonce, { resolve, reject, timer });
      this.send(OP.FRAME, { cmd: 'SET_ACTIVITY', args: { pid: process.pid, activity: activity || undefined }, nonce });
    });
  }

  close() {
    if (this.sock) { try { this.sock.destroy(); } catch { /* déjà fermé */ } }
    this.onClose();
  }
}

module.exports = { DiscordIpc };
