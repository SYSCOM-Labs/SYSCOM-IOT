'use strict';

const { normalizeDeviceClass } = require('./resolve-downlink-class.cjs');

/**
 * Comportamiento de downlinks según clase LoRaWAN (definida en plantilla / decode-config).
 * C: TX inmediata (`imme`), no esperar uplink.
 * A/B: ventana RX tras uplink; si falla, cola diferida hasta próximo uplink.
 */

/**
 * @param {unknown} raw
 * @returns {'A'|'B'|'C'}
 */
function normalizeLorawanClassLetter(raw) {
  return normalizeDeviceClass(raw);
}

/**
 * @param {'A'|'B'|'C'|string} cls
 * @returns {boolean}
 */
function downlinkDeferUntilUplink(cls) {
  return normalizeLorawanClassLetter(cls) !== 'C';
}

/**
 * @param {'A'|'B'|'C'|string} cls
 * @returns {boolean}
 */
function downlinkUsesClassCImme(cls) {
  return normalizeLorawanClassLetter(cls) === 'C';
}

/**
 * ¿Aún da tiempo de programar RX1/RX2 en el futuro?
 * La ventana RF de clase A es RECEIVE_DELAY (1–5 s) tras el uplink, no 35 s.
 * Encolar después hace que el gateway reciba un `tmst` en el pasado → TOO_LATE y el nodo no aplica el comando.
 *
 * @param {number} elapsedMs milisegundos desde `lastUplinkWallMs`
 * @param {number|null|undefined} rxDelaySec RECEIVE_DELAY_1 de la sesión (Join-Accept)
 * @param {{ windowMode?: string, rx2AfterRx1Sec?: number, slackMs?: number }} [opts]
 * @returns {boolean}
 */
function classARxStillOpen(elapsedMs, rxDelaySec, opts = {}) {
  const elapsed = Number(elapsedMs);
  if (!Number.isFinite(elapsed) || elapsed < 0) return false;
  const delaySec = Math.max(1, Math.min(15, Number(rxDelaySec) > 0 ? Number(rxDelaySec) : 1));
  const afterRx1 = Math.max(0, Number(opts.rx2AfterRx1Sec) > 0 ? Number(opts.rx2AfterRx1Sec) : 1);
  const slackRaw = opts.slackMs;
  const slack =
    slackRaw != null && Number.isFinite(Number(slackRaw)) ? Math.max(0, Number(slackRaw)) : 300;
  const rx1Ms = delaySec * 1000;
  const mode = String(opts.windowMode || 'RX1').trim().toUpperCase();
  const targetMs = mode === 'RX2' || mode === 'SCHED_RX2' || mode === 'WINDOW2' ? rx1Ms + afterRx1 * 1000 : rx1Ms;
  return elapsed + slack < targetMs;
}

/**
 * Tras un uplink, `processDataUp` reserva silencio clase C (`postUplinkQuietMs`).
 * Un segundo `scheduleClassCNotBeforeMs(now)` avanza `prev + classCTxGapMs`.
 * Ese floor no debe aplicarse a PULL_RESP clase A: RX1 (1–5 s) ya habría cerrado
 * y el gateway rechaza el `tmst` con TOO_LATE.
 *
 * @param {number} postUplinkQuietMs
 * @param {number} classCTxGapMs
 * @param {number|null|undefined} rxDelaySec
 * @param {number} [slackMs]
 * @returns {boolean}
 */
function classCGwFloorMissesClassARx1(postUplinkQuietMs, classCTxGapMs, rxDelaySec, slackMs) {
  const quiet = Number(postUplinkQuietMs);
  const gap = Number(classCTxGapMs);
  if (!Number.isFinite(quiet) || !Number.isFinite(gap) || quiet < 0 || gap < 0) return false;
  const floorDelayMs = quiet + gap;
  const delaySec = Math.max(1, Math.min(15, Number(rxDelaySec) > 0 ? Number(rxDelaySec) : 1));
  const slack =
    slackMs != null && Number.isFinite(Number(slackMs)) ? Math.max(0, Number(slackMs)) : 300;
  return floorDelayMs + slack >= delaySec * 1000;
}

/**
 * Solo clase C usa el hueco `imme` por gateway al encolar PULL_RESP.
 * Clase A/B deben salir de inmediato con `tmst` de RX1/ping; el uplink ya reservó el silencio clase C.
 *
 * @param {'A'|'B'|'C'|string} cls
 * @returns {boolean}
 */
function downlinkPullRespUsesClassCGwFloor(cls) {
  return normalizeLorawanClassLetter(cls) === 'C';
}

/**
 * Silencio mínimo antes de un `imme` de clase C.
 * Tiene que cubrir RX1+RX2 del último uplink: en US915 RX1 abre a los 5 s.
 * Un hueco de 2.5 s pide TX mientras el UG65 sigue en esa ventana y responde TOO_EARLY.
 *
 * @param {number} configuredQuietMs `SYSCOM_LNS_CLASS_C_POST_UPLINK_MS`
 * @param {number|null|undefined} rxDelaySec
 * @param {number} [rx2AfterRx1Sec]
 * @param {number} [guardMs]
 * @returns {number}
 */
function classCImmeQuietMs(configuredQuietMs, rxDelaySec, rx2AfterRx1Sec, guardMs) {
  const configured = Number(configuredQuietMs);
  const cfg = Number.isFinite(configured) && configured > 0 ? configured : 0;
  const delaySec = Math.max(1, Math.min(15, Number(rxDelaySec) > 0 ? Number(rxDelaySec) : 1));
  const rx2Raw = Number(rx2AfterRx1Sec);
  const rx2 = Number.isFinite(rx2Raw) && rx2Raw >= 0 ? rx2Raw : 1;
  const guardRaw = Number(guardMs);
  const guard = Number.isFinite(guardRaw) && guardRaw > 0 ? guardRaw : 0;
  return Math.max(cfg, Math.round(delaySec * 1000 + rx2 * 1000 + guard));
}

/**
 * Cuándo puede salir el siguiente downlink clase C.
 * El silencio post-uplink no consume un turno de TX: si cada uplink sumara `gap`,
 * la cola se iría al futuro y el comando quedaría pendiente mientras la UI ya lo da por enviado.
 *
 * @param {number} nowMs
 * @param {number} requestedMs
 * @param {number} quietUntilMs
 * @param {number} prevTxMs último TX clase C realmente reservado (0 si no hay)
 * @param {number} gapMs
 * @returns {number}
 */
function nextClassCDownlinkMs(nowMs, requestedMs, quietUntilMs, prevTxMs, gapMs) {
  const now = Number(nowMs);
  const n = Number.isFinite(now) ? now : 0;
  const requested = Number(requestedMs);
  const quiet = Number(quietUntilMs);
  const prev = Number(prevTxMs);
  const gap = Number(gapMs);
  const floor = Math.max(
    n,
    Number.isFinite(requested) ? requested : 0,
    Number.isFinite(quiet) ? quiet : 0
  );
  const g = Number.isFinite(gap) && gap > 0 ? gap : 0;
  if (!(g > 0) || !(prev > 0)) return floor;
  return Math.max(floor, prev + g);
}

/**
 * RxDelay de TX clase A. Join-Accept US915 anuncia 5 s; una sesión con 1 (default SQL)
 * programa RX1 a +1 s y el nodo escucha a +5 s.
 * @param {number|null|undefined} sessionRxDelaySec
 * @param {boolean} isUs915
 * @returns {number}
 */
function resolveClassARxDelaySec(sessionRxDelaySec, isUs915) {
  const raw = sessionRxDelaySec != null ? Number(sessionRxDelaySec) : NaN;
  if (isUs915) {
    if (!Number.isFinite(raw) || raw < 1 || raw === 1) return 5;
    return Math.max(1, Math.min(15, raw));
  }
  if (Number.isFinite(raw) && raw >= 1) return Math.max(1, Math.min(15, raw));
  return 1;
}

/**
 * Evita rotar claves por un Join-Request **inmediato** tras un uplink de datos
 * (el Join-Accept ocuparía RX1 y no llevaría el HEX de válvula).
 *
 * No debe bloquear un rejoin real: Timewave hace AT+Link confirmado; si no hay ACK,
 * entra en OTAA. Un veto de horas deja al medidor mudo (y el botón de 5 s tampoco
 * reporta). Tampoco vetar si `pendingMacAck` sigue true: el nodo no vio el ACK.
 *
 * @param {{ fcntUp?: number, lastUplinkWallMs?: number, pendingMacAck?: boolean } | null | undefined} session
 * @param {number} nowMs
 * @param {number} suppressMs 0 = no suprimir
 */
function shouldSuppressOtaaJoinForLiveSession(session, nowMs, suppressMs) {
  const win = Number(suppressMs);
  if (!Number.isFinite(win) || win <= 0 || !session) return false;
  if (session.pendingMacAck === true) return false;
  const fcntUp = Number(session.fcntUp);
  if (!Number.isFinite(fcntUp) || fcntUp < 0) return false;
  const t = Number(session.lastUplinkWallMs);
  if (!Number.isFinite(t) || t <= 0) return false;
  const now = Number(nowMs);
  if (!Number.isFinite(now) || now <= 0) return false;
  const age = now - t;
  return age >= 0 && age < win;
}

/**
 * Prioridad PULL_RESP al vaciar un HEX clase A en RX1.
 * La cola diferida guardaba 0 y el ACK MAC / clase C (128) salían antes → TOO_LATE.
 */
const CLASS_A_UPLINK_FLUSH_PRIORITY = 254;

function classAUplinkFlushPriority(rowPriority) {
  const p = Number(rowPriority);
  const base = Number.isFinite(p) ? Math.max(0, Math.min(255, Math.floor(p))) : 0;
  return Math.max(base, CLASS_A_UPLINK_FLUSH_PRIORITY);
}

/**
 * Un uplink confirmado exige ACK, pero no si eso tapa el HEX de aplicación (válvula).
 * Solo ACK FPort 0 cuando no hay comando encolado ni flush hecho (el flush ya lleva el bit ACK).
 * DeviceTimeAns / LinkCheckAns ya llevan el bit ACK: no mandar un segundo FPort 0 vacío.
 */
function shouldSendMacAckOnlyAfterUplink({
  flushed,
  deferredStillQueued,
  pendingMacAck,
  macAnsSent,
  suppressQueuedFlush,
}) {
  if (!pendingMacAck) return false;
  if (flushed) return false;
  if (deferredStillQueued && !suppressQueuedFlush) return false;
  if (macAnsSent) return false;
  return true;
}

/**
 * Copia del mismo uplink (otra pasarela o reintento confirmado). fCnt no avanzó.
 * El primer uplink tras join deja fcnt_up en -1 y no cuenta como retransmisión.
 */
function isRetransmittedUplinkFcnt(previousFcnt, nextFcnt) {
  const prev = Number(previousFcnt);
  const next = Number(nextFcnt);
  if (!Number.isFinite(prev) || prev < 0) return false;
  if (!Number.isFinite(next) || next < 0) return false;
  return (next >>> 0) === (prev >>> 0);
}

/** CID DeviceTimeReq / DeviceTimeAns (LoRaWAN 1.0.3). */
const DEVICE_TIME_CID = 0x0d;
/** Unix 1980-01-06 00:00:00 UTC; GPS time del ANS suma leap seconds. */
const GPS_UNIX_OFFSET_SEC = 315964800;
const GPS_LEAP_SECONDS = 18;

/**
 * LinkCheckAns (LoRaWAN 1.0.x, bajada): CID 0x02 + margin + GwCnt.
 * 0x03 en bajada es LinkADRReq (máscara de canales / DR). Con 0x03 el nodo
 * no ve el LinkCheckAns, cuenta fallo y tras 2–3 uplinks reintenta OTAA o se calla.
 */
const LINK_CHECK_ANS_CID = 0x02;

/**
 * Bajada US915 en 923 MHz (RX1/RX2). El UG65 no transmite esa frecuencia en el
 * `rfch` del uplink (suele ser 1). La cadena 0 es la que sí sale en ese gateway.
 * Sin esto el ACK y el LinkCheckAns no salen, el clase A reintenta el join y queda fuera de línea.
 * @param {number} freqMhz
 * @param {number} uplinkRfch
 * @param {string|undefined} envOverride `SYSCOM_LNS_TX_RFCH_IMME_US915`
 */
function us915DownlinkRfch(freqMhz, uplinkRfch, envOverride) {
  const freq = Number(freqMhz);
  const up = Number(uplinkRfch);
  const fallback = Number.isFinite(up) && up >= 0 && up <= 7 ? up : 0;
  if (!Number.isFinite(freq) || freq < 920) return fallback;
  if (envOverride != null && String(envOverride).trim() !== '') {
    const forced = parseInt(String(envOverride).trim(), 10);
    if (Number.isFinite(forced) && forced >= 0 && forced <= 7) return forced;
  }
  return 0;
}

/**
 * @param {number} margin 0..254 (dB)
 * @param {number} gwCnt gateways que oyeron el uplink
 * @returns {Buffer}
 */
function buildLinkCheckAnsMac(margin, gwCnt) {
  const m = Number(margin);
  const g = Number(gwCnt);
  return Buffer.from([
    LINK_CHECK_ANS_CID,
    Math.max(0, Math.min(254, Number.isFinite(m) ? Math.floor(m) : 0)),
    Math.max(0, Math.min(255, Number.isFinite(g) ? Math.floor(g) : 1)),
  ]);
}

/**
 * Milesight reintenta el Join Request cada ~15 s. Si cada JR genera claves nuevas,
 * el nodo se queda con el primer Join-Accept que oye y el servidor con el último.
 * Mientras la sesión recién creada no tenga uplink de datos, hay que reenviar el mismo PHY.
 *
 * @param {{ fcntUp?: number, lastUplinkWallMs?: number } | null | undefined} session
 * @param {number} nowMs
 * @param {number} holdMs
 */
function shouldResendSameJoinAccept(session, nowMs, holdMs) {
  const hold = Number(holdMs);
  if (!Number.isFinite(hold) || hold <= 0 || !session) return false;
  const fcntUp = Number(session.fcntUp);
  if (Number.isFinite(fcntUp) && fcntUp >= 0) return false;
  const t = Number(session.lastUplinkWallMs);
  if (!Number.isFinite(t) || t <= 0) return false;
  const now = Number(nowMs);
  if (!Number.isFinite(now)) return false;
  const age = now - t;
  return age >= 0 && age < hold;
}

/**
 * DeviceTimeAns: CID + GPS seconds LE + fracción 1/256 s.
 * @param {number} [nowMs]
 * @returns {Buffer}
 */
function buildDeviceTimeAnsMac(nowMs) {
  const t = Number(nowMs);
  const ms = Number.isFinite(t) && t > 0 ? t : Date.now();
  const unixSec = Math.floor(ms / 1000);
  const gpsSec = (unixSec - GPS_UNIX_OFFSET_SEC + GPS_LEAP_SECONDS) >>> 0;
  const frac = Math.floor(((ms % 1000) / 1000) * 256) & 0xff;
  const buf = Buffer.alloc(6);
  buf[0] = DEVICE_TIME_CID;
  buf.writeUInt32LE(gpsSec, 1);
  buf[5] = frac;
  return buf;
}

function uplinkMacPayloadLenAfterCid(cid) {
  switch (cid & 0xff) {
    case 0x02:
      return 0;
    case 0x03:
      return 1;
    case 0x04:
      return 0;
    case 0x05:
      return 1;
    case 0x06:
      return 2;
    case 0x07:
      return 1;
    case 0x08:
    case 0x09:
      return 0;
    case 0x0a:
      return 1;
    case 0x0d:
      return 0;
    default:
      return -1;
  }
}

function macBufferHasCid(buf, wantCid) {
  if (!Buffer.isBuffer(buf) || !buf.length) return false;
  const target = wantCid & 0xff;
  let i = 0;
  while (i < buf.length) {
    const cid = buf[i] & 0xff;
    if (cid === target) return true;
    const plen = uplinkMacPayloadLenAfterCid(cid);
    if (plen < 0 || i + 1 + plen > buf.length) return false;
    i += 1 + plen;
  }
  return false;
}

/**
 * Timewave (y otros) mandan DeviceTimeReq en FPort 0 (`0D`) o en FOpts.
 * Sin DeviceTimeAns el nodo reintenta OTAA y el HEX de RX1 queda en una sesión muerta.
 * @param {number|null|undefined} fPort
 * @param {Buffer|null|undefined} plainFrmpayload
 * @param {Buffer|null|undefined} fopts
 */
function uplinkHasDeviceTimeReq(fPort, plainFrmpayload, fopts) {
  const plain = Buffer.isBuffer(plainFrmpayload) ? plainFrmpayload : Buffer.alloc(0);
  const opts = Buffer.isBuffer(fopts) ? fopts : Buffer.alloc(0);
  if (Number(fPort) === 0 && macBufferHasCid(plain, DEVICE_TIME_CID)) return true;
  if (macBufferHasCid(opts, DEVICE_TIME_CID)) return true;
  return false;
}

/**
 * Si el concentrador rechaza un TX clase A (TOO_LATE), hay que devolver el HEX a la cola
 * diferida: reintentar el mismo `tmst` o pasarlo a `imme` no lo oye un nodo a pilas.
 * @returns {{ fPort: number, payloadHex: string, deviceClass: string, confirmed: boolean, devEui: string } | null}
 */
function parseClassAAppRestoreFromPullJson(pullRespJson) {
  let o = pullRespJson;
  if (typeof pullRespJson === 'string') {
    try {
      o = JSON.parse(pullRespJson);
    } catch {
      return null;
    }
  }
  if (!o || typeof o !== 'object') return null;
  if (o._syscomLnsKind === 'join_accept') return null;
  const r = o._syscomAppRestore;
  if (!r || typeof r !== 'object') return null;
  const hex = String(r.payloadHex || '')
    .replace(/\s/g, '')
    .toLowerCase();
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(hex)) return null;
  const cls = normalizeLorawanClassLetter(r.deviceClass);
  if (cls === 'C') return null;
  if (o.txpk && o.txpk.imme === true) return null;
  const fPort = Math.floor(Number(r.fPort));
  if (!Number.isFinite(fPort) || fPort < 1 || fPort > 223) return null;
  const deui = String(r.devEui || '')
    .replace(/[^0-9a-fA-F]/g, '')
    .toLowerCase();
  return {
    fPort,
    payloadHex: hex,
    deviceClass: cls,
    confirmed: Boolean(r.confirmed),
    devEui: deui.length === 16 ? deui : '',
  };
}

module.exports = {
  normalizeLorawanClassLetter,
  downlinkDeferUntilUplink,
  downlinkUsesClassCImme,
  classARxStillOpen,
  classCGwFloorMissesClassARx1,
  downlinkPullRespUsesClassCGwFloor,
  classCImmeQuietMs,
  nextClassCDownlinkMs,
  resolveClassARxDelaySec,
  shouldSuppressOtaaJoinForLiveSession,
  CLASS_A_UPLINK_FLUSH_PRIORITY,
  classAUplinkFlushPriority,
  shouldSendMacAckOnlyAfterUplink,
  isRetransmittedUplinkFcnt,
  parseClassAAppRestoreFromPullJson,
  DEVICE_TIME_CID,
  buildDeviceTimeAnsMac,
  uplinkHasDeviceTimeReq,
  LINK_CHECK_ANS_CID,
  buildLinkCheckAnsMac,
  us915DownlinkRfch,
  shouldResendSameJoinAccept,
};
