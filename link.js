// Conexión entre dispositivos (celulares como micrófonos de la tablet). Usa WebRTC a través de PeerJS.
// La señalización inicial (encontrarse) usa el servicio público de PeerJS; el audio va directo entre los dispositivos.

const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // sin 0/O/1/I para que se pueda dictar
export const newCode = (len = 5, rnd = Math.random) => Array.from({ length: len }, () => ALPHABET[Math.floor(rnd() * ALPHABET.length)]).join('');
export const normCode = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/[01OI]/g, '').slice(0, 8);
export const peerId = (code) => 'teleo-' + normCode(code);

/** Opciones del servidor de señalización. Por defecto, el público de PeerJS. Para pruebas: ?peerhost=…&peerport=…&peerpath=…&peersecure=1 */
export function peerOptions(params) {
  const o = { debug: 0, config: { iceServers: [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] },
    { urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'], username: 'peerjs', credential: 'peerjsp' },
  ], iceCandidatePoolSize: 2 } };
  const host = params?.get?.('peerhost');
  if (host) {
    o.host = host; o.port = +(params.get('peerport') || 9000); o.path = params.get('peerpath') || '/';
    o.secure = params.get('peersecure') === '1';
  }
  return o;
}

export function toInt16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) { const v = f32[i] > 1 ? 1 : f32[i] < -1 ? -1 : f32[i]; out[i] = v < 0 ? v * 0x8000 : v * 0x7fff; }
  return out.buffer;
}
export function fromInt16(buf) {
  const i16 = new Int16Array(buf.buffer ? buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) : buf);
  const out = new Float32Array(i16.length);
  for (let i = 0; i < i16.length; i++) out[i] = i16[i] / (i16[i] < 0 ? 0x8000 : 0x7fff);
  return out;
}

let libP = null;
export function loadPeerLib() {
  if (globalThis.peerjs?.Peer) return Promise.resolve(globalThis.peerjs.Peer);
  libP ||= new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'lib/peerjs.min.js';
    s.onload = () => (globalThis.peerjs?.Peer ? res(globalThis.peerjs.Peer) : rej(new Error('no se pudo cargar la conexión entre dispositivos')));
    s.onerror = () => { libP = null; rej(new Error('no se pudo cargar la conexión entre dispositivos (¿sin internet la primera vez?)')); };
    document.head.append(s);
  });
  return libP;
}

/** Lado tablet: abre una sala y recibe el audio de los celulares. */
export class RemoteHost {
  constructor({ code, opts = {}, onJoin, onAudio, onLeave, onCtl, onLog, onDead }) { Object.assign(this, { code, opts, onJoin, onAudio, onLeave, onCtl, onLog, onDead }); this.peers = new Map(); this.peer = null; }
  async start() {
    const Peer = await loadPeerLib();
    await new Promise((resolve, reject) => {
      this.peer = new Peer(peerId(this.code), this.opts);
      this.peer.on('open', resolve);
      this.peer.on('error', (e) => { if (!this.open) reject(new Error(e.type === 'unavailable-id' ? 'ese código ya está en uso' : (e.type === 'network' || e.type === 'server-error' || e.type === 'socket-error') ? 'no hay conexión con el servicio de salas (revisá internet)' : String(e.message || e.type))); });
      this.peer.on('connection', (conn) => { this.onLog?.('Un celular está intentando conectarse…'); this._conn(conn); });
      this.peer.on('disconnected', () => { this.onLog?.('La sala perdió contacto con el servicio; reconecto…'); try { this.peer.reconnect(); } catch {} });
    });
    this.open = true;
    // la sala tiene que seguir registrada en el servicio: si la tablet durmió o se cortó el internet, se reconecta sola
    this.peer.on('error', (e) => { if (e.type === 'unavailable-id' || e.type === 'network' || e.type === 'server-error' || e.type === 'socket-error') this.onLog?.('Sala: ' + e.type); });
    this._keep = setInterval(() => this.check(), 6000);
    this._vis = () => { if (!document.hidden) this.check(); }; document.addEventListener('visibilitychange', this._vis);
  }
  check() {
    const p = this.peer; if (!p) return;
    if (p.destroyed) { this.onLog?.('La sala se cerró sola; la vuelvo a abrir.'); this.onDead?.(); return; }
    if (p.disconnected) { try { p.reconnect(); } catch {} }
  }
  _conn(conn) {
    conn.on('data', (d) => {
      if (d && d.hello) { this.peers.set(conn.peer, { conn, name: String(d.name || 'Celular').slice(0, 24) }); this.onJoin?.(conn.peer, this.peers.get(conn.peer).name, d.mode || 'open'); }
      else if (d && (d.ptt || d.mode) && this.peers.has(conn.peer)) this.onCtl?.(conn.peer, d);
      else if (d && (d.byteLength !== undefined) && this.peers.has(conn.peer)) this.onAudio?.(conn.peer, fromInt16(d));
    });
    const bye = () => { if (this.peers.delete(conn.peer)) this.onLeave?.(conn.peer); };
    conn.on('close', bye); conn.on('error', bye);
  }
  /** Desconecta un celular: se le avisa para que no vuelva a conectarse solo. */
  kick(pid) { const p = this.peers.get(pid); if (!p) return; try { p.conn.send({ kick: true }); } catch {} this.peers.delete(pid); this.onLeave?.(pid); setTimeout(() => { try { p.conn.close(); } catch {} }, 400); }
  stop() { clearInterval(this._keep); if (this._vis) document.removeEventListener('visibilitychange', this._vis); for (const { conn } of this.peers.values()) try { conn.close(); } catch {} this.peers.clear(); try { this.peer?.destroy(); } catch {} this.peer = null; this.open = false; }
}

/** Lado celular: se conecta a la sala y manda su audio. */
export class RemoteMic {
  constructor({ code, name, mode = 'ptt', opts = {}, onState }) { Object.assign(this, { code, name, mode, opts, onState }); this.conn = null; this.peer = null; this.stopped = false; }
  async start() {
    const Peer = await loadPeerLib();
    this.stopped = false;
    this.onState?.('connecting', 'Paso 1 de 2: llamando al servicio de salas…');
    this.peer = new Peer(undefined, this.opts);
    this.peer.on('error', (e) => this._retry(e.type === 'peer-unavailable' ? 'no encuentro esa sala: revisá el código' : 'sin conexión con el servicio de salas (' + e.type + ')'));
    this.peer.on('disconnected', () => this._retry('sin conexión'));
    const ok = await new Promise((res) => { const t = setTimeout(() => res(false), 12000); this.peer.on('open', () => { clearTimeout(t); res(true); }); });
    if (!ok) { // el servicio público de salas no respondió: se vuelve a empezar de cero
      try { this.peer.destroy(); } catch {} this.peer = null;
      if (this.stopped) return;
      this.onState?.('lost', 'el servicio de salas no responde desde este celular (probá otra red o más tarde)');
      this.rt = setTimeout(() => this.start(), 3000); return;
    }
    this.onState?.('connecting', 'Paso 2 de 2: buscando la tablet…');
    this._connect();
  }
  _connect() {
    if (this.stopped || !this.peer || this.peer.destroyed) return;
    this.onState?.('connecting', 'Paso 2 de 2: buscando la tablet…');
    const conn = this.peer.connect(peerId(this.code), { reliable: true });
    this.conn = conn;
    clearTimeout(this.ct);
    this.ct = setTimeout(() => { // si en 12 s no se abre el canal, se avisa por qué y se reintenta
      if (conn.open || this.stopped || this.conn !== conn) return;
      const st = conn.peerConnection?.iceConnectionState || '';
      conn._tmo = true; try { conn.close(); } catch {}
      this._retry('no logro conectar con la tablet' + (st ? ' (' + st + ')' : '') + ': revisá que la sala esté abierta y que los dos tengan internet; si falla, probá con el mismo wifi');
    }, 12000);
    conn.on('open', () => { clearTimeout(this.ct); conn.send({ hello: true, name: this.name, mode: this.mode }); this.onState?.('open'); });
    conn.on('data', (d) => { if (d && d.kick) { this.stopped = true; clearTimeout(this.rt); this.onState?.('kicked'); } });
    conn.on('close', () => { if (!conn._tmo && this.conn === conn) this._retry('se cortó la conexión con la tablet'); });
    conn.on('error', () => { if (!conn._tmo && this.conn === conn) this._retry('se cortó la conexión con la tablet'); });
  }
  _retry(msg) {
    if (this.stopped) return;
    this.onState?.('lost', msg);
    clearTimeout(this.rt);
    this.rt = setTimeout(() => { if (this.peer?.disconnected && !this.peer.destroyed) { try { this.peer.reconnect(); } catch {} } this._connect(); }, 3000);
  }
  get ready() { return !!this.conn?.open; }
  sendCtl(o) { if (o.mode) this.mode = o.mode; if (this.conn?.open) try { this.conn.send(o); } catch {} }
  send(f32) { if (this.conn?.open && this.conn.dataChannel?.bufferedAmount < 1e6) try { this.conn.send(toInt16(f32)); } catch {} }
  stop() { this.stopped = true; clearTimeout(this.rt); clearTimeout(this.ct); try { this.conn?.close(); } catch {} try { this.peer?.destroy(); } catch {} }
}
