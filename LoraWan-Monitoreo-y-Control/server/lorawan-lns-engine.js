'use strict';

const crypto = require('crypto');
const lora_packet = require('lora-packet');
const { deriveSessionKeys10x, parseKeyHex32 } = require('./lorawan-lns-crypto');
const { lorawanUs915Only } = require('./lorawan-us915-region');
const { resolveDownlinkDeviceClassForLns } = require('./lib/resolve-downlink-class.cjs');
const {
  classARxStillOpen,
  classAUplinkFlushPriority,
  classCImmeQuietMs,
  nextClassCDownlinkMs,
  resolveClassARxDelaySec: resolveClassARxDelaySecFromSession,
  shouldSendMacAckOnlyAfterUplink,
  isRetransmittedUplinkFcnt,
  shouldSuppressOtaaJoinForLiveSession,
  buildDeviceTimeAnsMac,
  uplinkHasDeviceTimeReq,
  buildLinkCheckAnsMac,
  us915DownlinkRfch,
  shouldResendSameJoinAccept,
} = require('./lib/lorawan-class-behavior.cjs');
const { syncDeviceTemplateFromCatalog } = require('./lib/auto-fleet-sync.cjs');
const timewaveWaterMeter = require('./timewave-water-meter');

const LORAWAN_US915_ONLY = lorawanUs915Only();

/** Seguimiento en memoria de downlinks app con `track_tx_ack` (libera `setTimeout` al llegar GW_TX_ACK). */
const pendingDownlinks = new Map();
/** Cierres Timewave enviados en RX1 de un uplink de aplicación (FPort≥1) en esta sesión OTAA. */
const timewaveValveAppFlushCount = new Map();
/**
 * PHY del Join-Accept ya entregado a este DevEUI.
 * Los JR siguientes (Milesight, cada 15 s) reenvían este buffer: mismas claves, `tmst` del JR nuevo.
 */
const freshJoinAcceptPhyByEui = new Map();

function normGwPendingKey(gw) {
  return String(gw || '')
    .replace(/[^0-9a-fA-F]/g, '')
    .toLowerCase();
}

function envInt(name, def) {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) ? v : def;
}

function envFloat(name, def) {
  const v = parseFloat(process.env[name]);
  return Number.isFinite(v) ? v : def;
}

// ========== Defaults LNS (US915 / UG65; sobreescribibles por env) ==========
const RX1_DELAY_US_DEFAULT = 5_000_000;
const RX2_AFTER_RX1_SEC_DEFAULT = 1;
/** Espacio mínimo entre downlinks al mismo GW (clase C `imme` + Join-Accept + LinkCheckAns); UG65 / apagador + botón OTAA. */
const CLASS_C_TX_GAP_MS_DEFAULT = 4500;
const TX_ACK_TIMEOUT_MS_DEFAULT = 5000;

function getRx2AfterRx1Sec() {
  return envInt('SYSCOM_LNS_RX2_AFTER_RX1_SEC', RX2_AFTER_RX1_SEC_DEFAULT);
}

function getClassCTxGapMs() {
  return Math.max(0, envInt('SYSCOM_LNS_CLASS_C_TX_GAP_MS', CLASS_C_TX_GAP_MS_DEFAULT));
}

/** Tras cada uplink en el GW, evitar downlink clase C inmediato (TOO_EARLY en UG65). */
function getClassCPostUplinkQuietMs() {
  const gap = getClassCTxGapMs();
  return Math.max(1200, envInt('SYSCOM_LNS_CLASS_C_POST_UPLINK_MS', Math.max(1600, Math.floor(gap * 0.55))));
}

/** Alineado con `store.readLnsTxAckPruneSilenceMs` (timeout sin GW_TX_ACK). */
function getTxAckTimeoutMs() {
  for (const key of ['SYSCOM_LNS_TX_ACK_TIMEOUT_MS', 'SYSCOM_LNS_TX_ACK_SILENCE_MS']) {
    const raw = process.env[key];
    if (raw != null && String(raw).trim() !== '') {
      const n = parseInt(String(raw).trim(), 10);
      if (Number.isFinite(n)) return Math.max(3000, n);
    }
  }
  return TX_ACK_TIMEOUT_MS_DEFAULT;
}

/** Retardo RX1 en µs: override por env o RxDelay de sesión (seg) alineado al Join-Accept. */
function classARx1DelayUs(rxDelaySec) {
  if (process.env.SYSCOM_LNS_RX1_DELAY_US != null && String(process.env.SYSCOM_LNS_RX1_DELAY_US).trim() !== '') {
    return Math.max(1_000_000, envInt('SYSCOM_LNS_RX1_DELAY_US', RX1_DELAY_US_DEFAULT));
  }
  /** Si no hay `rxDelaySec` de sesión (p. ej. `null` en `buildTxpk`), US915 típico usa 5 s; con Join-Accept sigue viniendo 1–15 s explícitos. */
  const s = rxDelaySec != null ? Math.max(1, Math.min(15, Number(rxDelaySec))) : 5;
  return s * 1000000;
}

/**
 * RxDelay para TX clase A. El Join-Accept US915 anuncia 5 s; si la sesión quedó en 1
 * (valor por defecto al leer NULL), el LNS transmite a +1 s y el medidor escucha a +5 s → el comando no llega.
 */
function resolveClassARxDelaySec(session, gwBandUpper) {
  const isUs = isUs915Plan({ band: gwBandUpper }, null);
  return resolveClassARxDelaySecFromSession(session && session.rxDelaySec, isUs);
}

/** Espera real antes de un `imme` clase C: al menos hasta que cierren RX1 y RX2. */
function classCGatewayQuietMs(session) {
  return classCImmeQuietMs(
    getClassCPostUplinkQuietMs(),
    resolveClassARxDelaySec(session, ''),
    getRx2AfterRx1Sec(),
    envInt('SYSCOM_LNS_CLASS_C_RX_GUARD_MS', 1200)
  );
}

function classARxWindowMode() {
  const m = String(process.env.SYSCOM_LNS_CLASS_A_RX_WINDOW || 'RX1')
    .trim()
    .toUpperCase();
  if (m === 'RX2' || m === 'SCHED_RX2' || m === 'WINDOW2') return 'RX2';
  return 'RX1';
}

/**
 * Si es false (`SYSCOM_LNS_TX_ACK=0`), el FCnt down se confirma al encolar (sin esperar GW_TX_ACK).
 * `SYSCOM_LNS_TX_ACK_ENABLED` (si está definido) tiene prioridad sobre `SYSCOM_LNS_TX_ACK`.
 * Pruebas con gateways que no envían `txpk_ack` (p. ej. algunos UG65): use `SYSCOM_LNS_TX_ACK=0` o `SYSCOM_LNS_APP_DOWNLINK_TX_ACK=0`.
 * Los downlinks de aplicación en **clase C** ya no esperan GW_TX_ACK por defecto (ver `appDownlinkTxAckWanted`).
 */
function txAckTrackingEnabled() {
  const en = process.env.SYSCOM_LNS_TX_ACK_ENABLED;
  if (en != null && String(en).trim() !== '') {
    const v = String(en).trim().toLowerCase();
    return v !== '0' && v !== 'false' && v !== 'off';
  }
  return String(process.env.SYSCOM_LNS_TX_ACK || '1').trim() !== '0';
}

/** Alias explícito (`SYSCOM_LNS_TX_ACK_ENABLED` / `SYSCOM_LNS_TX_ACK`). */
function isTxAckEnabled() {
  return txAckTrackingEnabled();
}

/**
 * Downlinks de **aplicación** (API / UI): si `SYSCOM_LNS_APP_DOWNLINK_TX_ACK` está definido,
 * `0`/`off` = no esperar GW_TX_ACK; cualquier otro valor = sí (si el tracking global `SYSCOM_LNS_TX_ACK` está activo).
 * Si **no** está definido: **clase C** → no esperar GW_TX_ACK (muchas instalaciones UG65/Semtech: ACK tarde o token no correlacionado;
 * el nodo clase C recibe en ventana continua). Clase A/B → hereda `SYSCOM_LNS_TX_ACK` (defecto sí).
 */
function appDownlinkTxAckWanted(deviceClassNorm) {
  const raw = process.env.SYSCOM_LNS_APP_DOWNLINK_TX_ACK;
  if (raw != null && String(raw).trim() !== '') {
    const v = String(raw).trim().toLowerCase();
    if (v === '0' || v === 'false' || v === 'off') return false;
    return true;
  }
  if (deviceClassNorm === 'C') return false;
  /** Sin variable: no bloquear la flota por GW_TX_ACK (FCnt al encolar; reintentos sin 429). */
  return false;
}

/**
 * Si true: la fila `lorawan_lns_sessions` solo tras GW_TX_ACK del Join-Accept (útil si el GW puede rechazar TX).
 * Si false: `lnsUpsertSessionJoin` al encolar Join-Accept (**por defecto**): muchos forwarders no envían TX_ACK y sin fila el nodo queda “offline”.
 * `SYSCOM_LNS_JOIN_COMMIT_ON_TX_ACK=1` fuerza diferido; `=0` fuerza inmediato.
 */
function joinSessionCommitDeferred() {
  const raw = process.env.SYSCOM_LNS_JOIN_COMMIT_ON_TX_ACK;
  if (raw != null && String(raw).trim() !== '') {
    const v = String(raw).trim().toLowerCase();
    if (v === '0' || v === 'false' || v === 'off' || v === 'immediate') return false;
    if (v === '1' || v === 'true' || v === 'on' || v === 'tx_ack' || v === 'deferred') return true;
  }
  return false;
}

/**
 * Tras un join, el nodo puede reenviar Join Request varias veces (RX perdido, etc.).
 * Si cada vez asignamos un DevAddr nuevo, la BD y el firmware se desalinean → MIC inválido.
 * Reutilizar el mismo DevAddr durante unos segundos mantiene la dirección estable; las claves se derivan
 * con `lora-packet.generateSessionKeys10` (LoRaWAN 1.0.x), igual que el Join-Accept.
 * Desactivar: SYSCOM_LNS_JOIN_REUSE_DEVADDR_MS=0
 */
function joinReuseDevAddrWindowMs() {
  return Math.max(0, envInt('SYSCOM_LNS_JOIN_REUSE_DEVADDR_MS', 120000));
}

/** Margen extra (ms) tras el hueco clase C antes de encolar Join-Accept (mismo GW que el apagador). */
function joinExtraTxGapMs() {
  return Math.max(0, envInt('SYSCOM_LNS_JOIN_EXTRA_TX_GAP_MS', 400));
}

function txPower() {
  return envInt('SYSCOM_LNS_TX_POWER', 14);
}

function classARx1WindowMs() {
  return envInt('SYSCOM_LNS_CLASS_A_RX1_WINDOW_MS', 35000);
}

/**
 * Clase C: programar TX con `tmst` del reloj del GW (último uplink), no `imme`.
 * Por defecto **imme** (UG65 con apagador clase A + termostato C: `tmst` suele dar TOO_EARLY).
 * `SYSCOM_LNS_CLASS_C_USE_GATEWAY_TMST=1` activa programación por tmst.
 */
function classCUseGatewayTmst() {
  const raw = process.env.SYSCOM_LNS_CLASS_C_USE_GATEWAY_TMST;
  if (raw != null && String(raw).trim() !== '') {
    return String(raw).trim() === '1';
  }
  return false;
}

function appDownlinkDefaultPriority() {
  return Math.max(0, Math.min(255, envInt('SYSCOM_LNS_APP_DOWNLINK_PRIORITY', 128)));
}

/** µs a sumar a `rxpk.tmst` para downlink clase C programado (defecto 500 ms). No usar wall-clock: el GW ignora Date.now. */
function classCTmstOffsetUs() {
  return Math.max(50_000, envInt('SYSCOM_LNS_CLASS_C_TMST_OFFSET_US', 500_000));
}

function netIdBuf() {
  const hex = String(process.env.SYSCOM_LNS_NET_ID || '000001').replace(/\s/g, '');
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) return Buffer.from('000001', 'hex');
  return Buffer.from(hex, 'hex');
}

/** LoRaWAN US902-928 (US915): RX2 por defecto RP001 — 923.3 MHz, DR8 = SF12BW500. */
const US915_RX2_DEFAULT_FREQ = 923.3;
const US915_RX2_DEFAULT_DATR = 'SF12BW500';

/**
 * Join-Accept `DLSettings` (1.0.x): nibble bajo = Rx2DR, bits altos = Rx1DROffset.
 * US915 exige Rx2DR = 8 (SF12BW500) para alinear con `rx2Defaults` / `txpk.datr` del LNS.
 * Con 0x00 el dispositivo escucha Rx2 en DR0 (SF10BW125) y no decodifica downlinks a SF12BW500.
 * Override: `SYSCOM_LNS_JOIN_DL_SETTINGS_US` (0–255). Otros planes: `SYSCOM_LNS_JOIN_DL_SETTINGS`.
 */
const US915_JOIN_DL_SETTINGS_RX2_DR8 = 0x08;

/**
 * US915 Join-Accept CFList (16 B, RP001): ChMask0..4 en LE (10 B) + RFU (5 B) + CFListType 0x01.
 * FSB `n`: 8 canales 125 kHz + un 500 kHz (p. ej. FSB2 → índices 8–15 y 65).
 * Desactivar: `SYSCOM_LNS_JOIN_US915_CFLIST=0`.
 * Subbanda si el alta no trae `FSB` en el texto: `SYSCOM_LNS_JOIN_US915_FSB` (1–8), por defecto **2** (8–15 + 65).
 */
function buildUs915JoinCfList16ForFsb(fsbN) {
  const fsb = Math.max(1, Math.min(8, Math.floor(Number(fsbN)) || 2));
  const idx = Math.floor((fsb - 1) / 2);
  const useHighBlock = (fsb - 1) % 2 === 1;
  const chMask125 = useHighBlock ? 0xff00 : 0x00ff;
  const chMask4 = (1 << (fsb - 1)) & 0xff;
  const out = Buffer.alloc(16, 0);
  out.writeUInt16LE(chMask125, idx * 2);
  out.writeUInt16LE(chMask4, 8);
  out[15] = 0x01;
  return out;
}

function resolveUs915JoinFsbFromGatewayBand(gwBandUpper) {
  const b = String(gwBandUpper || '').toUpperCase();
  const m = b.match(/FSB\s*(\d+)/);
  if (m) {
    const n = parseInt(m[1], 10);
    if (Number.isFinite(n) && n >= 1 && n <= 8) return n;
  }
  return Math.max(1, Math.min(8, envInt('SYSCOM_LNS_JOIN_US915_FSB', 2)));
}

function us915JoinCfListForJoin(gwBandUpper) {
  if (String(process.env.SYSCOM_LNS_JOIN_US915_CFLIST || '').trim() === '0') {
    return Buffer.alloc(0);
  }
  const fsb = resolveUs915JoinFsbFromGatewayBand(gwBandUpper);
  return buildUs915JoinCfList16ForFsb(fsb);
}

function isUs915Plan(opts, rxpk) {
  if (LORAWAN_US915_ONLY) return true;
  const band = (opts && opts.band != null ? String(opts.band) : '').trim().toUpperCase();
  if (band.startsWith('US902') || band.includes('US915')) return true;
  return upFreqInUs915Range(rxpk && rxpk.freq);
}

/**
 * RX2 / downlink inmediato: US915 por defecto en despliegue (SYSCOM_LNS_US915_ONLY distinto de 0).
 * Si define `SYSCOM_LNS_RX2_FREQ` (y opcionalmente `SYSCOM_LNS_RX2_DATR`), aplica como override global.
 * Sin override: US915 → 923.3 MHz + SF12BW500; con US915_ONLY=0 y plan EU → 869.525 + SF12BW125.
 * Opcional solo US: `SYSCOM_LNS_RX2_FREQ_US`, `SYSCOM_LNS_RX2_DATR_US`.
 */
function rx2Defaults(isUs915) {
  const codr = process.env.SYSCOM_LNS_RX2_CODR || '4/5';
  const rawFreq = process.env.SYSCOM_LNS_RX2_FREQ;
  const hasGlobalFreq = rawFreq != null && String(rawFreq).trim() !== '';
  const rawDatr = process.env.SYSCOM_LNS_RX2_DATR;
  const hasGlobalDatr = rawDatr != null && String(rawDatr).trim() !== '';

  if (hasGlobalFreq) {
    return {
      freq: envFloat('SYSCOM_LNS_RX2_FREQ', isUs915 ? US915_RX2_DEFAULT_FREQ : 869.525),
      datr: hasGlobalDatr ? String(rawDatr).trim() : (isUs915 ? US915_RX2_DEFAULT_DATR : 'SF12BW125'),
      codr,
    };
  }
  if (isUs915) {
    const fUs = process.env.SYSCOM_LNS_RX2_FREQ_US;
    const hasUsFreq = fUs != null && String(fUs).trim() !== '';
    const dUs = process.env.SYSCOM_LNS_RX2_DATR_US;
    const hasUsDatr = dUs != null && String(dUs).trim() !== '';
    return {
      freq: hasUsFreq ? envFloat('SYSCOM_LNS_RX2_FREQ_US', US915_RX2_DEFAULT_FREQ) : US915_RX2_DEFAULT_FREQ,
      datr: hasUsDatr ? String(dUs).trim() : US915_RX2_DEFAULT_DATR,
      codr,
    };
  }
  return {
    freq: envFloat('SYSCOM_LNS_RX2_FREQ', 869.525),
    datr: process.env.SYSCOM_LNS_RX2_DATR || 'SF12BW125',
    codr,
  };
}

function normalizeDeviceClass(v) {
  const u = String(v || 'A')
    .trim()
    .toUpperCase();
  return u === 'B' || u === 'C' ? u : 'A';
}

/**
 * Cálculo de frecuencia RX1 para US915 (RP001).
 * 923.3 + (canal_subida % 8) * 0.6 MHz.
 * Los centros 500 kHz (903.0 + n·1.6, p. ej. 904.6 MHz = canal 65 en UG65/FSB2) deben resolverse **antes** que la
 * rejilla 125 kHz: 904.6 también cae en [902.3, 914.9] y `round((f-902.3)/0.2)` daría un canal erróneo (p. ej. 12).
 */
function getUs915Rx1Freq(upFreqMhz) {
  const f = Number(upFreqMhz);
  if (!Number.isFinite(f)) return upFreqMhz;
  const tol500 = 0.081;
  const tol125 = 0.051;
  for (let n = 0; n <= 7; n += 1) {
    const c = 903.0 + n * 1.6;
    if (Math.abs(f - c) <= tol500) {
      const ch = 64 + n;
      const downCh = ch % 8;
      return parseFloat((923.3 + downCh * 0.6).toFixed(1));
    }
  }
  if (f >= 902.25 && f <= 915.05) {
    const n125 = Math.round((f - 902.3) / 0.2);
    if (n125 >= 0 && n125 <= 63) {
      const c125 = 902.3 + n125 * 0.2;
      if (Math.abs(f - c125) <= tol125) {
        const downCh = n125 % 8;
        return parseFloat((923.3 + downCh * 0.6).toFixed(1));
      }
    }
  }
  return upFreqMhz;
}

/**
 * Mapeo de DataRate RX1 para US915 (RP002, Rx1DROffset = 0).
 * Subida DR0..DR4 → bajada DR10..DR13 en 500 kHz (mismo SF, BW125→BW500; DR4 SF8/500 → SF7/500).
 */
function getUs915Rx1Datr(upDatr) {
  const drMap = {
    SF10BW125: 'SF10BW500', // DR0 → DR10
    SF9BW125: 'SF9BW500', // DR1 → DR11
    SF8BW125: 'SF8BW500', // DR2 → DR12
    SF7BW125: 'SF7BW500', // DR3 → DR13
    SF8BW500: 'SF7BW500', // DR4 → DR13
  };
  return drMap[upDatr] || 'SF12BW500';
}

/**
 * @param {Buffer} phy
 * @param {{ tmst?: number, freq?: number, datr?: string, codr?: string, rfch?: number }} rxpk
 * @param {{ imme?: boolean, rxDelaySec?: number, classAWindow?: 'RX1'|'RX2', band?: string, classCScheduledTmst?: boolean }} [opts]
 */
function buildTxpk(phy, rxpk, opts) {
  const useImme = opts && opts.imme === true;
  const scheduleClassCTmst = Boolean(opts && opts.classCScheduledTmst);
  const useGatewayTmstClassC =
    scheduleClassCTmst &&
    rxpk &&
    Number.isFinite(Number(rxpk.tmst)) &&
    Number(rxpk.tmst) > 0;
  const rxDelaySec =
    opts && opts.rxDelaySec != null ? Math.max(1, Math.min(15, Number(opts.rxDelaySec))) : null;
  const classAWindow = (opts && opts.classAWindow) || 'RX1';
  const isUs915 = isUs915Plan(opts, rxpk);

  const r2 = rx2Defaults(isUs915);
  const rfch = rxpk && rxpk.rfch != null ? Number(rxpk.rfch) : 0;
  const omitCodr500 =
    String(process.env.SYSCOM_LNS_TXPK_OMIT_CODR_BW500 || '').trim() === '1' &&
    String(r2.datr || '').includes('BW500');
  const base = {
    rfch,
    powe: txPower(),
    modu: 'LORA',
    ipol: true,
    size: phy.length,
    data: phy.toString('base64'),
  };

  if (useGatewayTmstClassC) {
    base.imme = false;
    base.tmst = (Number(rxpk.tmst) + classCTmstOffsetUs()) >>> 0;
    base.freq = r2.freq;
    base.datr = r2.datr;
    if (!omitCodr500) base.codr = r2.codr;
    if (isUs915) base.rfch = us915DownlinkRfch(base.freq, base.rfch, process.env.SYSCOM_LNS_TX_RFCH_IMME_US915);
    return { txpk: base };
  }

  /** Clase A / B (y join): siempre `tmst` respecto al reloj del concentrador (`rxpk.tmst`). */
  if (!useImme) {
    base.imme = false;
    if (classAWindow === 'RX2') {
      const afterRx1Sec = getRx2AfterRx1Sec();
      const secOffset = (rxDelaySec != null ? rxDelaySec : 1) + afterRx1Sec;
      base.tmst = (Number(rxpk.tmst) + secOffset * 1_000_000) >>> 0;
      base.freq = r2.freq;
      base.datr = r2.datr;
      if (!omitCodr500) base.codr = r2.codr;
    } else {
      base.tmst = (Number(rxpk.tmst) + classARx1DelayUs(rxDelaySec)) >>> 0;
      if (isUs915) {
        base.freq = getUs915Rx1Freq(Number(rxpk.freq));
        base.datr = getUs915Rx1Datr(rxpk.datr);
      } else {
        base.freq = Number(rxpk.freq);
        base.datr = String(rxpk.datr || r2.datr);
      }
      if (
        !(
          String(process.env.SYSCOM_LNS_TXPK_OMIT_CODR_BW500 || '').trim() === '1' &&
          String(base.datr || '').includes('BW500')
        )
      ) {
        base.codr = String(rxpk.codr || '4/5');
      }
    }
    if (isUs915) base.rfch = us915DownlinkRfch(base.freq, base.rfch, process.env.SYSCOM_LNS_TX_RFCH_IMME_US915);
    return { txpk: base };
  }

  base.imme = true;
  base.freq = r2.freq;
  base.datr = r2.datr;
  if (!omitCodr500) base.codr = r2.codr;
  if (isUs915) base.rfch = us915DownlinkRfch(base.freq, base.rfch, process.env.SYSCOM_LNS_TX_RFCH_IMME_US915);
  return { txpk: base };
}

function upFreqInUs915Range(freq) {
  if (!Number.isFinite(Number(freq))) return false;
  const f = Number(freq);
  // Heurística sin banda de gateway: US915 vs AU915 se solapan arriba de ~915 MHz; límite 915 evita AU915.
  return f >= 902.0 && f <= 915.0;
}

/** Métricas de radio desde rxpk Semtech (GWMP) para telemetría / ingesta. */
function radioMetaFromRxpk(rxpk) {
  if (!rxpk || typeof rxpk !== 'object') return {};
  const out = {};
  if (rxpk.rssi != null && Number.isFinite(Number(rxpk.rssi))) out.rssi = Number(rxpk.rssi);
  if (rxpk.lsnr != null && Number.isFinite(Number(rxpk.lsnr))) {
    const sn = Number(rxpk.lsnr);
    out.lsnr = sn;
    out.snr = sn;
  }
  if (rxpk.freq != null && Number.isFinite(Number(rxpk.freq))) out.freq = Number(rxpk.freq);
  if (rxpk.datr != null && String(rxpk.datr).trim() !== '') {
    const d = String(rxpk.datr).trim();
    out.datr = d;
    out.datarate = d;
    out.dr = d;
  }
  return out;
}

/**
 * Retardo wall-time antes de devolver Join-Accept en PULL_RESP.
 * Debe ser **0** por defecto: el `txpk.tmst` ya apunta a JR+RxDelay en reloj del GW; retrasar aquí
 * hacía que el forwarder recibiera el downlink **tarde** → `TX_ACK` TOO_LATE y el nodo nunca completaba OTAA.
 * Solo diagnóstico: `SYSCOM_LNS_JOIN_QUEUE_NOT_BEFORE_MS` > 0.
 */
function joinPullQueueNotBeforeMs() {
  return Math.max(0, envInt('SYSCOM_LNS_JOIN_QUEUE_NOT_BEFORE_MS', 0));
}

/** PingSlotInfoAns (LoRaWAN 1.0.x): CID 0x11 + 3 B freq + 1 B (DR|Periodicity). */
function tryParsePingSlotInfoAns(plainBuf) {
  if (!plainBuf || plainBuf.length < 5) return null;
  for (let i = 0; i <= plainBuf.length - 5; i += 1) {
    if (plainBuf[i] !== 0x11) continue;
    const periodicity = plainBuf[i + 4] & 0x07;
    const dr = (plainBuf[i + 4] >> 3) & 0x07;
    return { periodicity, dr };
  }
  return null;
}

function estimateClassBNotBeforeMs(session) {
  const now = Date.now();
  const bp = envInt('SYSCOM_LNS_CLASSB_BEACON_PERIOD_MS', 128000);
  const p = session.classBPingPeriodicity;
  if (p >= 0 && p <= 7) {
    const slotMs = Math.max(30, 2 ** p * 30);
    let w = slotMs - (now % slotMs);
    if (w < 15) w += slotMs;
    return now + w;
  }
  let w = bp - (now % bp);
  if (w < 20) w += bp;
  return now + Math.min(w, bp);
}

function buf8ToHex16(buf) {
  return buf.toString('hex').toLowerCase();
}

/**
 * LoRaWAN 1.0.x: el MIC y el AES del payload usan un FCnt de **32 bits**; en el aire solo van los 16 bits bajos.
 * Hay que reconstruir los 16 bits altos con el último FCnt guardado en sesión (igual que ChirpStack / NS).
 * @param {number} sessionFcntUp último FCnt confirmado (32 bits, o -1 si aún no hubo uplink)
 * @param {number} wireFcnt16 valor de `p.getFCnt()` (16 bits del PHYPayload)
 * @returns {{ fcnt32: number, fCntMSBytes: Buffer }}
 */
function resolveFcnt32ForMic(sessionFcntUp, wireFcnt16) {
  const lo = Number(wireFcnt16) & 0xffff;
  const msb = Buffer.alloc(2);
  if (!Number.isFinite(lo)) {
    msb.writeUInt16BE(0, 0);
    return { fcnt32: 0, fCntMSBytes: msb };
  }
  if (sessionFcntUp == null || sessionFcntUp < 0) {
    msb.writeUInt16BE(0, 0);
    return { fcnt32: lo >>> 0, fCntMSBytes: msb };
  }
  const prev = sessionFcntUp >>> 0;
  const prevHi = (prev >>> 16) & 0xffff;
  let cand = (((prevHi & 0xffff) << 16) >>> 0) + (lo & 0xffff);
  /** Igual que el contador guardado = retransmisión, no un rollover. `<=` lo subía 65536 y el resto de uplinks parecía un retroceso. */
  if (cand < prev) cand = (cand + 0x10000) >>> 0;
  msb.writeUInt16BE((cand >>> 16) & 0xffff, 0);
  return { fcnt32: cand >>> 0, fCntMSBytes: msb };
}

/**
 * Orden de prueba de FCnt MSB (2 B) para verifyMIC/decrypt cuando la sesión SQLite
 * quedó desalineada respecto al contador real del nodo (solo este LNS, sin otro NS).
 * @returns {Buffer[]}
 */
function listFcntMsbCandidatesForMic(sessionFcntUp, wireFcnt16) {
  const lo = Number(wireFcnt16) & 0xffff;
  if (!Number.isFinite(lo)) return [Buffer.from([0, 0])];
  const primary = resolveFcnt32ForMic(sessionFcntUp, wireFcnt16).fCntMSBytes;
  const out = [];
  const push = (buf) => {
    if (!buf || buf.length !== 2) return;
    const k = buf.toString('hex');
    if (out.some((b) => b.toString('hex') === k)) return;
    out.push(Buffer.from(buf));
  };
  push(primary);
  const z = Buffer.alloc(2);
  z.writeUInt16BE(0, 0);
  push(z);
  /** Primer uplink tras join (fcnt_up = -1 en BD): probar algunos MSB altos por si el stack envía FCnt ya en bloque alto. */
  if (sessionFcntUp == null || sessionFcntUp < 0) {
    for (const hi of [1, 2, 0xffff, 0xfffe, 0xfffd]) {
      const b = Buffer.alloc(2);
      b.writeUInt16BE(hi & 0xffff, 0);
      push(b);
    }
  }
  if (sessionFcntUp != null && sessionFcntUp >= 0) {
    const prevHi = (sessionFcntUp >>> 16) & 0xffff;
    const spread = Math.min(
      32,
      Math.max(8, parseInt(process.env.SYSCOM_LNS_FCNT_MSB_SEARCH || '16', 10) || 16)
    );
    for (let d = -spread; d <= spread; d += 1) {
      const b = Buffer.alloc(2);
      b.writeUInt16BE((prevHi + d + 65536) % 65536, 0);
      push(b);
    }
  }
  const ph = primary.readUInt16BE(0);
  for (let d = -3; d <= 3; d += 1) {
    const b = Buffer.alloc(2);
    b.writeUInt16BE((ph + d + 65536) % 65536, 0);
    push(b);
  }
  return out;
}

function fcnt32FromMsbAndWireLo(msbBuf, wireFcnt16) {
  const lo = Number(wireFcnt16) & 0xffff;
  const hi = msbBuf.readUInt16BE(0) & 0xffff;
  return (((hi & 0xffff) << 16) >>> 0) | (lo & 0xffff);
}

/**
 * Longitud del payload MAC en uplink (end-device → NS), LoRaWAN 1.0.x.
 * @returns {number} bytes tras el CID; -1 = CID desconocido (se aborta el barrido).
 */
function uplinkMacPayloadLenAfterCid(cid) {
  switch (cid & 0xff) {
    case 0x02:
      return 0; // LinkCheckReq
    case 0x03:
      return 1; // LinkADRAns
    case 0x04:
      return 0; // DutyCycleAns
    case 0x05:
      return 1; // RXParamSetupAns
    case 0x06:
      return 2; // DevStatusAns
    case 0x07:
      return 1; // NewChannelAns
    case 0x08:
    case 0x09:
      return 0; // RXTimingSetupAns, TXParamSetupAns
    case 0x0a:
      return 1; // DlChannelAns
    case 0x0d:
      return 0; // DeviceTimeReq
    default:
      return -1;
  }
}

function macBufferContainsLinkCheckReq(buf) {
  if (!buf || !buf.length) return false;
  let i = 0;
  while (i < buf.length) {
    const cid = buf[i] & 0xff;
    const plen = uplinkMacPayloadLenAfterCid(cid);
    if (plen < 0) return false;
    if (cid === 0x02) return true;
    i += 1 + plen;
  }
  return false;
}

/**
 * Milesight WS101 (manual): en OTAA con «rejoin mode» manda LinkCheckReq; si no hay respuesta, re-join.
 * Los MAC pueden ir en FOpts (p. ej. con FPort 85) o en FRMPayload con FPort 0.
 */
function otaaUplinkHasLinkCheckReq(packet, fPort, plainFrmpayload) {
  const fopts = packet && packet.FOpts && Buffer.isBuffer(packet.FOpts) ? packet.FOpts : Buffer.alloc(0);
  if (macBufferContainsLinkCheckReq(fopts)) return true;
  if (fPort === 0 && plainFrmpayload && plainFrmpayload.length) {
    return macBufferContainsLinkCheckReq(plainFrmpayload);
  }
  return false;
}

function linkCheckAnsToDeviceEnabled() {
  return String(process.env.SYSCOM_LNS_LINK_CHECK_ANS || '1').trim() !== '0';
}

/**
 * Margen del LinkCheckAns (0..254 dB). Con SNR del uplink se usa ese valor,
 * como hace un LNS (Datacake / ChirpStack). `SYSCOM_LNS_LINK_CHECK_ANS_MARGIN`
 * solo si está definido: si no, un 10 fijo no describe el enlace real.
 */
function linkCheckMarginDb(snr) {
  const raw = process.env.SYSCOM_LNS_LINK_CHECK_ANS_MARGIN;
  if (raw != null && String(raw).trim() !== '') {
    const n = parseInt(String(raw).trim(), 10);
    return Math.max(0, Math.min(254, Number.isFinite(n) ? n : 0));
  }
  const s = Number(snr);
  if (!Number.isFinite(s)) return 10;
  return Math.max(0, Math.min(254, Math.round(s)));
}

function deviceTimeAnsToDeviceEnabled() {
  return String(process.env.SYSCOM_LNS_DEVICE_TIME_ANS || '1').trim() !== '0';
}

/**
 * @param {{
 *   store: object,
 *   saveIngestEntry: (userId: string, data: object) => void,
 *   runLegacyUplink: (userId: string, body: object) => void,
 *   insertUiEvent?: (userId: string, devEui: string, eventType: string, metaJson: string | null) => void,
 * }} ctx
 */
function createLorawanLnsEngine(ctx) {
  const { store, saveIngestEntry, runLegacyUplink } = ctx;
  const insertUiEvent =
    typeof ctx.insertUiEvent === 'function'
      ? ctx.insertUiEvent
      : (uid, deui, type, meta) => store.lnsInsertUiEvent(uid, deui, type, meta);

  function storePendingDownlink(userId, gatewayEui, devEui, fCnt, timeoutMs) {
    const g = normGwPendingKey(gatewayEui);
    const d = String(devEui || '')
      .replace(/[^0-9a-fA-F]/g, '')
      .toLowerCase();
    if (g.length !== 16 || d.length !== 16) return;
    const key = `${g}:${d}`;
    const prev = pendingDownlinks.get(key);
    if (prev && prev.timeout) clearTimeout(prev.timeout);
    const uid = String(userId || '').trim();
    const timeout = setTimeout(() => {
      pendingDownlinks.delete(key);
      console.warn('[LNS] Timeout txpk_ack (memoria)', key);
      try {
        if (typeof store.lnsDeletePendingAppDownlinksForDev === 'function') {
          store.lnsDeletePendingAppDownlinksForDev(uid, d);
        }
      } catch (e) {
        console.warn('[LNS] timeout cola app:', e.message);
      }
      if (typeof store.lnsHandleTxAck === 'function') {
        try {
          store.lnsHandleTxAck(g, 'TIMEOUT', { devEui: d });
        } catch {
          /* ignore */
        }
      }
      try {
        insertUiEvent(
          uid,
          d,
          'downlink_gateway_ack',
          JSON.stringify({
            ok: false,
            error: 'TIMEOUT_NO_GW_TX_ACK',
            fCnt: fCnt != null ? Number(fCnt) : null,
            gatewayEui: g,
            timeout: true,
            source: 'memory_timer',
          })
        );
      } catch (e2) {
        console.warn('[LNS] timeout UI event:', e2.message);
      }
    }, timeoutMs);
    if (typeof timeout.unref === 'function') timeout.unref();
    pendingDownlinks.set(key, { userId: uid, devEui: d, fCnt, timeout, gatewayEui: g });
  }

  function resolvePendingDownlink(gatewayEui, devEui, error) {
    const g = normGwPendingKey(gatewayEui);
    const d =
      devEui != null
        ? String(devEui)
            .replace(/[^0-9a-fA-F]/g, '')
            .toLowerCase()
        : '';
    if (d.length === 16) {
      const key = `${g}:${d}`;
      const entry = pendingDownlinks.get(key);
      if (entry) {
        clearTimeout(entry.timeout);
        pendingDownlinks.delete(key);
        console.log('[LNS] Downlink memoria resuelto', key, 'error=', error);
        return true;
      }
    }
    for (const [key, entry] of pendingDownlinks.entries()) {
      if (key.startsWith(`${g}:`)) {
        clearTimeout(entry.timeout);
        pendingDownlinks.delete(key);
        console.log('[LNS] Downlink memoria resuelto (primer gw)', key, 'error=', error);
        return true;
      }
    }
    return false;
  }

  function handleTxAck(gatewayEui, error, ackPayload) {
    const p = ackPayload && typeof ackPayload === 'object' ? ackPayload : {};
    const devFromAck =
      p.devEui != null
        ? String(p.devEui)
            .replace(/[^0-9a-fA-F]/g, '')
            .toLowerCase()
        : '';
    if (devFromAck.length === 16) {
      resolvePendingDownlink(gatewayEui, devFromAck, error);
    } else {
      resolvePendingDownlink(gatewayEui, null, error);
    }
  }

  /** Contador de MIC inválidos solo para diagnóstico (la sesión ya no se purga por esto). */
  const micFailStreak = new Map();
  /** Data up sin sesión: evitar spam en consola (DevAddr tras purga / nodo sin rejoin). */
  const dataUpNoSessionLogAt = new Map();
  /** Máximo un aviso de «sin sesión» por usuario en este intervalo (varios DevAddr distintos / radio vecina). */
  const dataUpNoSessionAnyLogAt = new Map();
  /** Join OTAA de nodos no dados de alta en la cuenta (radio vecina / otro tenant). */
  const joinUnknownLogAt = new Map();
  /** MIC datos inválido: mismo DevAddr puede spamear cada uplink. */
  const micDataInvalidLogAt = new Map();
  /** Tras un join OTAA, el nodo puede seguir unos segundos con el DevAddr viejo; aquí anotamos el par user+addr viejo → dev_eui (TTL). */
  const supersededDevAddrHint = new Map();
  /**
   * Siguiente `not_before_ms` (epoch) para downlinks clase C al mismo GW+usuario.
   * Sin esto, varios `imme` seguidos → GW_TX_ACK **TOO_LATE** o **TOO_EARLY** (SX130x aún TX, cola HW o guard time tras RX).
   * Ajuste típico UG65 / ráfagas si hay **TOO_LATE / TOO_EARLY**: `SYSCOM_LNS_CLASS_C_TX_GAP_MS=1200`–`2200`.
   * Predeterminado **0** (máxima inmediatez); suba el valor si el concentrador rechaza TX en ráfaga.
   */
  const classCQuietUntilByGw = new Map();
  /** Epoch del último TX clase C reservado. No se mueve con cada uplink. */
  const classCLastTxMsByGw = new Map();
  /** Último `rxpk.tmst` / wall-time visto en el GW (cualquier nodo), para no programar clase C en el pasado del reloj SX130x. */
  const gwLastRxTmstByKey = new Map();
  const gwLastRxWallMsByKey = new Map();

  function gwActivityKey(userId, gatewayEuiNorm16) {
    return `${String(userId)}:${String(gatewayEuiNorm16 || '').toLowerCase()}`;
  }

  /** @param {number} tmst µs del concentrador (uint32) */
  function noteGwRxActivity(userId, gatewayEuiNorm16, tmst) {
    const k = gwActivityKey(userId, gatewayEuiNorm16);
    gwLastRxWallMsByKey.set(k, Date.now());
    const t = Number(tmst);
    if (!Number.isFinite(t) || t <= 0) return;
    const next = t >>> 0;
    const prev = gwLastRxTmstByKey.get(k);
    if (prev == null) {
      gwLastRxTmstByKey.set(k, next);
      return;
    }
    const delta = (next - (prev >>> 0)) >>> 0;
    if (delta > 0 && delta < 0x80000000) gwLastRxTmstByKey.set(k, next);
  }

  function resolveTmstBaseForGw(userId, gatewayEuiNorm16, sessionTmst) {
    const k = gwActivityKey(userId, gatewayEuiNorm16);
    const gw = gwLastRxTmstByKey.get(k);
    const sess = Number(sessionTmst) > 0 ? Number(sessionTmst) >>> 0 : 0;
    if (gw == null || gw === 0) return sess;
    if (sess === 0) return gw >>> 0;
    const dGw = (gw - sess) >>> 0;
    const dSess = (sess - gw) >>> 0;
    return dGw < dSess ? gw >>> 0 : sess;
  }

  function gwLastUplinkWallMs(userId, gatewayEuiNorm16, sessionWallMs) {
    const k = gwActivityKey(userId, gatewayEuiNorm16);
    const gwWall = gwLastRxWallMsByKey.get(k);
    const sw = sessionWallMs != null ? Number(sessionWallMs) : 0;
    if (gwWall == null) return sw || null;
    return Math.max(gwWall, sw || 0);
  }

  function noteClassCGatewayQuiet(userId, gatewayEuiNorm16, untilMs) {
    const k = gwActivityKey(userId, gatewayEuiNorm16);
    const until = Number(untilMs) || 0;
    const prev = classCQuietUntilByGw.get(k) || 0;
    if (until > prev) classCQuietUntilByGw.set(k, until);
  }

  function scheduleClassCNotBeforeMs(userId, gatewayEuiNorm16, wallFloorMs) {
    const k = gwActivityKey(userId, gatewayEuiNorm16);
    const eligible = nextClassCDownlinkMs(
      Date.now(),
      wallFloorMs,
      classCQuietUntilByGw.get(k) || 0,
      classCLastTxMsByGw.get(k) || 0,
      getClassCTxGapMs()
    );
    classCLastTxMsByGw.set(k, eligible);
    return eligible;
  }

  function micFailStreakKey(userId, devAddrHex) {
    return `${userId}:${String(devAddrHex || '').toUpperCase()}`;
  }

  function clearMicFailStreak(userId, devAddrHex) {
    micFailStreak.delete(micFailStreakKey(userId, devAddrHex));
  }

  function pruneSupersededDevAddrHints() {
    const t = Date.now();
    for (const [key, v] of supersededDevAddrHint) {
      if (!v || v.exp <= t) supersededDevAddrHint.delete(key);
    }
  }

  /** `SYSCOM_LNS_LOG_UNKNOWN_JOIN=0` silencia joins de EUI no registrados. Si no, intervalo ms entre avisos (def. 5 min). */
  function unknownJoinLogPolicy() {
    const off = String(process.env.SYSCOM_LNS_LOG_UNKNOWN_JOIN || '').trim() === '0';
    if (off) return { silent: true, intervalMs: 0 };
    return { silent: false, intervalMs: Math.max(60_000, envInt('SYSCOM_LNS_UNKNOWN_JOIN_LOG_MS', 300_000)) };
  }

  /** Uplinks sin sesión que no son “hint” de rejoin: suelen ser otro nodo; log más espaciado (def. 5 min). */
  function guestNoSessionLogMs() {
    return Math.max(120_000, envInt('SYSCOM_LNS_GUEST_UPLINK_LOG_MS', 300_000));
  }

  /** Entre dos avisos «Data up sin sesión» del mismo usuario (cualquier DevAddr), def. 2 min. Silencia ráfagas de muchos nodos ajenos. */
  function dataUpNoSessionAnyLogMs() {
    return Math.max(30_000, envInt('SYSCOM_LNS_NO_SESSION_ANY_LOG_MS', 120_000));
  }

  function micDataInvalidLogMs() {
    return Math.max(30_000, envInt('SYSCOM_LNS_MIC_FAIL_LOG_MS', 90_000));
  }

  function recordMicFailureAndMaybePurgeSession(userId, devAddrHex, devEuiNorm) {
    const key = micFailStreakKey(userId, devAddrHex);
    const now = Date.now();
    const windowMs = Math.max(30_000, envInt('SYSCOM_LNS_MIC_FAIL_WINDOW_MS', 180_000));
    let e = micFailStreak.get(key);
    if (!e || now - e.firstTs > windowMs) {
      e = { count: 0, firstTs: now };
    }
    e.count += 1;
    micFailStreak.set(key, e);
    const streakNeed = Math.max(1, Math.min(20, envInt('SYSCOM_LNS_MIC_FAIL_STREAK', 12)));
    if (e.count === 1 || e.count % streakNeed === 0) {
      console.warn(
        '[LNS] MIC inválido acumulado',
        e.count,
        'para DevAddr',
        String(devAddrHex).toUpperCase(),
        'dev_eui',
        devEuiNorm,
        '(la sesión en esta cuenta NO se borra; suele ser tráfico de otra red o claves distintas en el aire).'
      );
    }
  }

  /**
   * DevAddr para este Join-Accept: reutiliza el de la sesión reciente del mismo DevEUI (anti-tormenta de joins).
   */
  function pickOtaaJoinDevAddrBuf(userId, devEuiHex16) {
    const reuseMs = joinReuseDevAddrWindowMs();
    if (reuseMs <= 0) {
      return store.lnsAllocateDevAddrBuf(userId);
    }
    const d = String(devEuiHex16 || '')
      .replace(/[^0-9a-fA-F]/g, '')
      .toLowerCase();
    if (d.length !== 16) {
      return store.lnsAllocateDevAddrBuf(userId);
    }
    const sess = store.lnsGetSessionByDevEui(userId, d);
    if (!sess || !sess.devAddr) {
      return store.lnsAllocateDevAddrBuf(userId);
    }
    const tWall = sess.lastUplinkWallMs != null ? Number(sess.lastUplinkWallMs) : 0;
    if (!Number.isFinite(tWall) || tWall <= 0) {
      return store.lnsAllocateDevAddrBuf(userId);
    }
    const age = Date.now() - tWall;
    if (age < 0 || age >= reuseMs) {
      return store.lnsAllocateDevAddrBuf(userId);
    }
    const hex = String(sess.devAddr || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
    if (hex.length !== 8) {
      return store.lnsAllocateDevAddrBuf(userId);
    }
    const buf = Buffer.from(hex, 'hex');
    if (buf.length !== 4) {
      return store.lnsAllocateDevAddrBuf(userId);
    }
    const other = store.lnsGetSessionByDevAddr(userId, hex);
    if (other && String(other.devEui).toLowerCase() !== d) {
      return store.lnsAllocateDevAddrBuf(userId);
    }
    console.log(
      '[LNS] OTAA: mismo DevAddr en join repetido',
      hex,
      'dev_eui',
      d,
      `(sesión actualizada hace ~${Math.round(age / 1000)} s; ventana ${Math.round(reuseMs / 1000)} s — SYSCOM_LNS_JOIN_REUSE_DEVADDR_MS)`
    );
    return buf;
  }

  /**
   * El HEX en el log puede ser un OPEN, un HEX viejo o basura de RX1 MAC.
   * En un uplink de aplicación (FPort 2) se arma un cierre fresco con el n.º de medidor de esta trama.
   */
  function listTimewaveDownlinkRows(userId, deui, deviceId) {
    let list = [];
    try {
      if (typeof store.listDownlinksForDevice === 'function') {
        list = store.listDownlinksForDevice(userId, deviceId, 80) || [];
      }
      if ((!list || !list.length) && typeof store.listDownlinks === 'function') {
        list = store.listDownlinks(userId, 120) || [];
      }
    } catch {
      list = [];
    }
    return list.filter((row) => {
      const rowDeui = String(row.devEUI || row.devEui || '')
        .replace(/[^0-9a-fA-F]/g, '')
        .toLowerCase();
      const rowDid = String(row.deviceId || '').trim();
      if (rowDeui.length === 16) return rowDeui === deui;
      if (rowDid && (rowDid === deviceId || rowDid.toLowerCase() === deui)) return true;
      return false;
    });
  }

  function lastTimewaveValveDownlinkWasClose(userId, deui) {
    const ud =
      (typeof store.getUserDeviceByDevEuiNorm === 'function'
        ? store.getUserDeviceByDevEuiNorm(userId, deui)
        : null) ||
      (typeof store.getUserDevice === 'function' ? store.getUserDevice(userId, deui) : null);
    const deviceId = ud && ud.deviceId ? String(ud.deviceId) : deui;
    for (const row of listTimewaveDownlinkRows(userId, deui, deviceId)) {
      const h = String(row.payloadHex || row.payload_hex || '')
        .replace(/\s/g, '')
        .toLowerCase();
      if (!timewaveWaterMeter.isStickyTimewaveValveHex(h)) continue;
      return timewaveWaterMeter.isTimewaveValveCloseHex(h);
    }
    const peek =
      typeof store.lnsPeekOldestDeferredAppDownlink === 'function'
        ? store.lnsPeekOldestDeferredAppDownlink(userId, deui)
        : null;
    if (peek && timewaveWaterMeter.isStickyTimewaveValveHex(peek.payloadHex)) {
      return timewaveWaterMeter.isTimewaveValveCloseHex(peek.payloadHex);
    }
    return false;
  }

  function dropStickyTimewaveIfValveConfirmed(userId, devEui, decodedOrPlain) {
    if (!timewaveWaterMeter.uplinkConfirmsValveCommand(decodedOrPlain)) return false;
    const row =
      typeof store.lnsPeekOldestDeferredAppDownlink === 'function'
        ? store.lnsPeekOldestDeferredAppDownlink(userId, devEui)
        : null;
    if (row && timewaveWaterMeter.isStickyTimewaveValveHex(row.payloadHex)) {
      store.lnsDeleteDeferredAppDownlinkById(row.id);
      if (typeof store.markDownlinkLogFlushedByPendingId === 'function') {
        try {
          store.markDownlinkLogFlushedByPendingId(userId, row.id, { valveConfirmed: true });
        } catch {
          /* ignore */
        }
      }
    }
    timewaveValveAppFlushCount.delete(`${userId}:${devEui}`);
    console.log('[LNS] Válvula Timewave cerrada según el medidor; cola diferida liberada →', devEui);
    return true;
  }

  /** Un cierre nuevo (no reenviar el HEX del log). Solo si el usuario pidió cerrar y el medidor sigue abierta. */
  function queueFreshTimewaveCloseIfNeeded(userId, devEui, twDecoded) {
    if (!twDecoded || twDecoded.timewave_protocol !== true) return false;
    if (timewaveWaterMeter.uplinkConfirmsValveCommand(twDecoded)) return false;
    if (!lastTimewaveValveDownlinkWasClose(userId, devEui)) return false;
    const meter = timewaveWaterMeter.normalizeTimewaveMeterNo12(twDecoded.timewave_meterNo);
    if (!meter) return false;
    const peek =
      typeof store.lnsPeekOldestDeferredAppDownlink === 'function'
        ? store.lnsPeekOldestDeferredAppDownlink(userId, devEui)
        : null;
    if (peek && timewaveWaterMeter.isTimewaveValveCloseHex(peek.payloadHex)) return true;
    if (peek && timewaveWaterMeter.isStickyTimewaveValveHex(peek.payloadHex)) {
      store.lnsDeleteDeferredAppDownlinkById(peek.id);
    }
    let hex;
    try {
      hex = timewaveWaterMeter.buildValveCommand(meter, false).toString('hex');
    } catch {
      return false;
    }
    const ins = store.lnsInsertDeferredAppDownlink(userId, devEui, 2, hex, {
      deviceClass: 'A',
      priority: 254,
      origin: 'timewave_valve_retry',
    });
    if (ins && ins.ok) {
      if (!ins.duplicate) {
        console.log('[LNS] Cierre Timewave fresco encolado (FPort 2, n.º medidor', meter, ') →', devEui);
      }
      return true;
    }
    return false;
  }

  function timewaveValveFlushSlot(userId, deui) {
    const raw = timewaveValveAppFlushCount.get(`${userId}:${deui}`);
    if (raw == null) return null;
    if (typeof raw === 'number') return { count: raw, at: 0 };
    return { count: Number(raw.count) || 0, at: Number(raw.at) || 0 };
  }

  function canFlushTimewaveValveOnAppUplink(userId, deui) {
    const max = Math.max(1, envInt('SYSCOM_LNS_TIMEWAVE_VALVE_APP_FLUSH_MAX', 3));
    const windowMs = Math.max(
      60_000,
      envInt('SYSCOM_LNS_TIMEWAVE_VALVE_APP_FLUSH_WINDOW_MS', 30 * 60 * 1000)
    );
    const slot = timewaveValveFlushSlot(userId, deui);
    if (!slot) return true;
    if (slot.at && Date.now() - slot.at >= windowMs) {
      timewaveValveAppFlushCount.delete(`${userId}:${deui}`);
      return true;
    }
    return slot.count < max;
  }

  function noteTimewaveValveAppFlush(userId, deui) {
    const k = `${userId}:${deui}`;
    const prev = timewaveValveFlushSlot(userId, deui);
    timewaveValveAppFlushCount.set(k, {
      count: (prev ? prev.count : 0) + 1,
      at: prev && prev.at ? prev.at : Date.now(),
    });
  }

  function macAnswerForUplink(packet, fPort, plain, snr) {
    const parts = [];
    if (deviceTimeAnsToDeviceEnabled() && uplinkHasDeviceTimeReq(fPort, plain, packet && packet.FOpts)) {
      parts.push(buildDeviceTimeAnsMac());
    }
    if (linkCheckAnsToDeviceEnabled() && otaaUplinkHasLinkCheckReq(packet, fPort, plain)) {
      parts.push(
        buildLinkCheckAnsMac(
          linkCheckMarginDb(snr),
          Math.max(0, Math.min(255, envInt('SYSCOM_LNS_LINK_CHECK_ANS_GW_CNT', 1)))
        )
      );
    }
    return parts.length ? Buffer.concat(parts) : null;
  }

  /**
   * Una sola trama en RX1 (prioridad por encima de un clase C ya encolado).
   * Milesight cuenta como fallo cualquier RX1 que no traiga LinkCheckAns.
   */
  function enqueueClassAMacDownlink(userId, devEui, payloadBuf, extra) {
    const ackOnly = !payloadBuf || !payloadBuf.length;
    const adr = extra && Object.prototype.hasOwnProperty.call(extra, 'adr') ? Boolean(extra.adr) : undefined;
    return enqueueAppDownlink(userId, devEui, 0, ackOnly ? Buffer.alloc(0) : payloadBuf, {
      skipTxAckTrack: true,
      fromUplinkFlush: true,
      ackOnly,
      priority: classAUplinkFlushPriority(0),
      ...(adr != null ? { adr } : {}),
    });
  }

  function rememberFreshJoinAccept(devEui, phy) {
    const hold = Math.max(15_000, joinReuseDevAddrWindowMs() || 120_000);
    freshJoinAcceptPhyByEui.set(devEui, { phy, exp: Date.now() + hold });
  }

  function processJoin(gatewayUserId, gatewayEuiNorm, p, rxpk) {
    const joinEui = buf8ToHex16(p.AppEUI);
    const devEui = buf8ToHex16(p.DevEUI);
    let row = store.lnsFindOtaaDeviceRow(gatewayUserId, joinEui, devEui);
    let ownerUserId = gatewayUserId;
    if (!row && typeof store.lnsFindOtaaDeviceRowInSuperadminPool === 'function') {
      const pool = store.lnsFindOtaaDeviceRowInSuperadminPool(joinEui, devEui);
      if (pool) {
        row = pool.row;
        ownerUserId = pool.userId;
        console.log('[LNS] OTAA join: pool superadmin unificado →', ownerUserId, 'devEUI', devEui);
      }
    }
    if (!row && typeof store.lnsFindOtaaDeviceRowGlobal === 'function') {
      const global = store.lnsFindOtaaDeviceRowGlobal(joinEui, devEui);
      if (global) {
        row = global.row;
        ownerUserId = global.userId;
        console.log(
          '[LNS] OTAA join: dispositivo en cuenta',
          ownerUserId,
          'recibido por gateway de cuenta',
          gatewayUserId,
          'devEUI',
          devEui
        );
      }
    }
    if (!row) {
      const pol = unknownJoinLogPolicy();
      if (!pol.silent) {
        const jk = `${gatewayUserId}:${devEui}:${joinEui}`;
        const now = Date.now();
        const last = joinUnknownLogAt.get(jk) || 0;
        if (now - last >= pol.intervalMs) {
          joinUnknownLogAt.set(jk, now);
          console.warn(
            '[LNS] Join sin dispositivo OTAA en app (no es su alta; suele ser radio vecina): devEUI',
            devEui,
            'JoinEUI',
            joinEui,
            `— próximo aviso en ~${Math.round(pol.intervalMs / 60000)} min o SYSCOM_LNS_LOG_UNKNOWN_JOIN=0 para silenciar.`
          );
        }
      }
      return false;
    }
    const appKeyBuf = parseKeyHex32(row.app_key);
    if (!appKeyBuf || !lora_packet.verifyMIC(p, undefined, appKeyBuf)) {
      console.warn('[LNS] Join Request MIC inválido o AppKey incorrecto');
      return false;
    }
    if (rxpk && rxpk.tmst != null) {
      noteGwRxActivity(ownerUserId, gatewayEuiNorm, Number(rxpk.tmst));
    }

    const existingSess = store.lnsGetSessionByDevEui(ownerUserId, devEui);
    /** 45 s: cubre JR duplicado en el mismo ciclo; no bloquear OTAA real (antes 3 h y el medidor quedaba mudo). */
    const suppressJoinMs = envInt('SYSCOM_LNS_SUPPRESS_JOIN_IF_LIVE_MS', 45_000);
    if (shouldSuppressOtaaJoinForLiveSession(existingSess, Date.now(), suppressJoinMs)) {
      console.log(
        '[LNS] Join-Request ignorado: sesión de datos viva (fcntUp',
        existingSess.fcntUp,
        'DevAddr',
        existingSess.devAddr,
        '). El HEX encolado sale en el próximo uplink de aplicación, no en el join.',
        'dev_eui',
        devEui,
        `(SYSCOM_LNS_SUPPRESS_JOIN_IF_LIVE_MS=${suppressJoinMs})`
      );
      return true;
    }

    const cachedJa = freshJoinAcceptPhyByEui.get(devEui);
    if (
      cachedJa &&
      Buffer.isBuffer(cachedJa.phy) &&
      cachedJa.phy.length > 0 &&
      cachedJa.exp > Date.now() &&
      shouldResendSameJoinAccept(existingSess, Date.now(), joinReuseDevAddrWindowMs())
    ) {
      const gwResend =
        store.lnsGetGatewayByEui(ownerUserId, gatewayEuiNorm) ||
        store.lnsGetGatewayByEui(gatewayUserId, gatewayEuiNorm) ||
        (typeof store.lnsGetGatewayByEuiAnyUser === 'function'
          ? store.lnsGetGatewayByEuiAnyUser(gatewayEuiNorm)
          : null);
      const gwBandResend = gwResend ? String(gwResend.frequencyBand || '').toUpperCase() : '';
      const pullResend = buildTxpk(cachedJa.phy, rxpk, {
        imme: false,
        rxDelaySec: existingSess.rxDelaySec,
        band: gwBandResend,
      });
      pullResend._syscomLnsKind = 'join_accept';
      if (typeof store.lnsCancelPendingJoinAcceptsForDev === 'function') {
        store.lnsCancelPendingJoinAcceptsForDev(ownerUserId, devEui);
      }
      existingSess.lastGatewayEui = gatewayEuiNorm;
      if (rxpk && rxpk.tmst != null) existingSess.lastRxTmst = Number(rxpk.tmst);
      if (rxpk && rxpk.freq != null) existingSess.lastRxFreq = Number(rxpk.freq);
      if (rxpk && rxpk.datr != null) existingSess.lastRxDatr = String(rxpk.datr);
      if (rxpk && rxpk.codr != null) existingSess.lastRxCodr = String(rxpk.codr);
      if (rxpk && rxpk.rfch != null) existingSess.lastRxRfch = Number(rxpk.rfch);
      store.lnsUpdateSessionAfterUplink(devEui, existingSess);
      store.lnsEnqueuePullResp(ownerUserId, gatewayEuiNorm, pullResend, Date.now(), 255, { devEui });
      console.log(
        '[LNS] Join-Accept reenviado con las mismas claves (RX1 de este JR, sin rotar DevAddr) →',
        devEui
      );
      return true;
    }

    let devAddrBuf;
    try {
      devAddrBuf = pickOtaaJoinDevAddrBuf(ownerUserId, devEui);
    } catch (e) {
      console.error('[LNS]', e.message);
      return false;
    }
    const appNonce = crypto.randomBytes(3);
    const nid = netIdBuf();
    const { nwkSKey, appSKey } = deriveSessionKeys10x(appKeyBuf, appNonce, nid, p.DevNonce);

    const gw =
      store.lnsGetGatewayByEui(ownerUserId, gatewayEuiNorm) ||
      store.lnsGetGatewayByEui(gatewayUserId, gatewayEuiNorm) ||
      (typeof store.lnsGetGatewayByEuiAnyUser === 'function'
        ? store.lnsGetGatewayByEuiAnyUser(gatewayEuiNorm)
        : null);
    const gwBand = gw ? String(gw.frequencyBand || '').toUpperCase() : '';
    // Banda preferente desde BD del gateway; si no hay fila, heurística por frecuencia del uplink.
    const isUs915Join = isUs915Plan({ band: gwBand }, rxpk);

    let secUser = envInt('SYSCOM_LNS_RX_DELAY_SEC', 1);
    // Join-Accept RX1 delay (campo RxDelay): US915 → 5 s
    if (isUs915Join) secUser = 5;

    const rxEncoded = secUser <= 0 ? 0 : Math.min(15, secUser);
    const rxDelaySec = rxEncoded === 0 ? 1 : rxEncoded;

    const joinDlSettings = isUs915Join
      ? Math.max(0, Math.min(255, envInt('SYSCOM_LNS_JOIN_DL_SETTINGS_US', US915_JOIN_DL_SETTINGS_RX2_DR8)))
      : Math.max(0, Math.min(255, envInt('SYSCOM_LNS_JOIN_DL_SETTINGS', 0)));

    const joinCfList = isUs915Join ? us915JoinCfListForJoin(gwBand) : Buffer.alloc(0);

    const ja = lora_packet.fromFields(
      {
        MType: 'Join Accept',
        AppNonce: appNonce,
        NetID: nid,
        DevAddr: devAddrBuf,
        DLSettings: joinDlSettings,
        RxDelay: rxEncoded,
        CFList: joinCfList,
      },
      null,
      null,
      appKeyBuf
    );
    const phy = ja.getPHYPayload();
    rememberFreshJoinAccept(devEui, phy);

    const ud = store.getUserDeviceByDevEuiNorm(ownerUserId, devEui);
    const telemetryDeviceId = ud && ud.deviceId ? ud.deviceId : devEui;
    /** Clase en sesión: `device_decode_config` (plantilla) gana sobre `user_devices` vacío. Prueba `deviceId` de alta y DevEUI. */
    let fromCfg = null;
    for (const key of [String(telemetryDeviceId), String(devEui || '')].filter(
      (k, i, a) => k && a.indexOf(k) === i
    )) {
      const cfg = store.getDeviceDecodeConfig(key);
      const raw = cfg.lorawanClass ?? cfg.lorawan_class;
      if (raw != null && String(raw).trim() !== '') {
        fromCfg = String(raw).trim();
        break;
      }
    }
    const fromUd = row.lorawan_class || row.lorawanClass;
    const rawJoinClass =
      fromCfg != null && String(fromCfg).trim() !== ''
        ? fromCfg
        : fromUd != null && String(fromUd).trim() !== ''
          ? String(fromUd).trim()
          : null;
    const deviceClass = normalizeDeviceClass(rawJoinClass || 'A');
    const displayName =
      (ud && ud.displayName) || (row.display_name != null ? row.display_name : '') || row.displayName || devEui;

    /** Con `SYSCOM_LNS_JOIN_COMMIT_ON_TX_ACK=1` la sesión se difiere hasta GW_TX_ACK (evita fila si el GW rechaza el Join-Accept). Por defecto se escribe al encolar. */
    const upsertPayload = {
      userId: ownerUserId,
      devEui,
      devAddr: devAddrBuf.toString('hex').toUpperCase(),
      nwkSKeyHex: nwkSKey.toString('hex'),
      appSKeyHex: appSKey.toString('hex'),
      lastGatewayEui: gatewayEuiNorm,
      lastRxTmst: rxpk.tmst != null ? Number(rxpk.tmst) : null,
      lastRxFreq: rxpk.freq != null ? Number(rxpk.freq) : null,
      lastRxDatr: rxpk.datr != null ? String(rxpk.datr) : '',
      lastRxCodr: rxpk.codr != null ? String(rxpk.codr) : '',
      lastRxRfch: rxpk.rfch != null ? Number(rxpk.rfch) : null,
      deviceClass,
      lastUplinkWallMs: Date.now(),
      classBPingPeriodicity: -1,
      classBDataRate: null,
      rxDelaySec,
      pendingMacAck: false,
    };

    const pullObj = buildTxpk(phy, rxpk, { imme: false, rxDelaySec, band: gwBand });
    /** Marca OTAA (todos los modelos/clases); evita tratar Join-Accept como downlink clase C en refresh/reintentos. */
    pullObj._syscomLnsKind = 'join_accept';
    const joinTs = Date.now();
    const radioJoin = radioMetaFromRxpk(rxpk);
    const explicitJoinDelay = joinPullQueueNotBeforeMs();
    /** Join-Accept OTAA: envío inmediato en cola PULL (tmst = JR+RxDelay). No usar hueco clase C. */
    const joinQueueNotBefore =
      explicitJoinDelay > 0 ? joinTs + explicitJoinDelay : joinTs;
    if (typeof store.lnsCancelPendingJoinAcceptsForDev === 'function') {
      const dropped = store.lnsCancelPendingJoinAcceptsForDev(ownerUserId, devEui);
      if (dropped > 0) {
        console.log('[LNS] Join-Accept pendientes descartados (rejoin):', dropped, 'dev_eui', devEui);
      }
    }
    const joinTelemetryProps = {
      devEUI: devEui,
      lorawan_event: 'join_accept_sent',
      devAddr: devAddrBuf.toString('hex').toUpperCase(),
      lorawan_class: deviceClass,
      connectStatus: 'joined',
      gateway_id: gatewayEuiNorm,
      join_dl_settings: joinDlSettings,
      join_rx_delay: rxEncoded,
      join_cflist_hex: joinCfList.length ? joinCfList.toString('hex').toUpperCase() : null,
      ...radioJoin,
    };
    const deferJoinDb = joinSessionCommitDeferred();
    if (!deferJoinDb) {
      pruneSupersededDevAddrHints();
      const prevSess = store.lnsGetSessionByDevEui(ownerUserId, devEui);
      if (prevSess && prevSess.devAddr) {
        const prevAddr = String(prevSess.devAddr).replace(/[^0-9a-fA-F]/g, '').toUpperCase();
        const nextAddr = devAddrBuf.toString('hex').toUpperCase();
        if (prevAddr.length === 8 && prevAddr !== nextAddr) {
          supersededDevAddrHint.set(micFailStreakKey(ownerUserId, prevAddr), {
            devEui,
            exp: Date.now() + 20 * 60 * 1000,
          });
        }
      }
      store.lnsUpsertSessionJoin(upsertPayload);
      timewaveValveAppFlushCount.delete(`${ownerUserId}:${devEui}`);
      saveIngestEntry(ownerUserId, {
        deviceId: telemetryDeviceId,
        deviceName: displayName,
        devEUI: devEui,
        properties: joinTelemetryProps,
        ts: joinTs,
      });
      store.lnsEnqueuePullResp(ownerUserId, gatewayEuiNorm, pullObj, joinQueueNotBefore, 255, {
        devEui,
      });
      console.log(
        '[LNS] OTAA Join-Accept encolado (sesión ya en BD; sin esperar GW_TX_ACK — predeterminado; use SYSCOM_LNS_JOIN_COMMIT_ON_TX_ACK=1 para diferir) →',
        devEui,
        devAddrBuf.toString('hex'),
        'clase',
        deviceClass
      );
    } else {
      store.lnsEnqueuePullResp(ownerUserId, gatewayEuiNorm, pullObj, joinQueueNotBefore, 255, {
        devEui,
        joinSessionCommit: {
          upsert: upsertPayload,
          telemetry: {
            deviceId: telemetryDeviceId,
            deviceName: displayName,
            properties: joinTelemetryProps,
            ts: joinTs,
          },
        },
      });
      console.log(
        '[LNS] OTAA Join-Accept encolado (sesión + telemetría tras TX_ACK del GW) →',
        devEui,
        devAddrBuf.toString('hex'),
        'clase',
        deviceClass
      );
    }
    return true;
  }

  function processDataUp(gatewayUserId, gatewayEuiNorm, p, rxpk) {
    const devAddrHex = p.DevAddr.toString('hex').toUpperCase();
    let session = store.lnsGetSessionByDevAddr(gatewayUserId, devAddrHex);
    if (!session && typeof store.lnsGetSessionByDevAddrInSuperadminPool === 'function') {
      const pool = store.lnsGetSessionByDevAddrInSuperadminPool(devAddrHex);
      if (pool) session = pool.session;
    }
    if (!session && typeof store.lnsGetSessionByDevAddrGlobal === 'function') {
      const global = store.lnsGetSessionByDevAddrGlobal(devAddrHex);
      if (global) session = global.session;
    }
    if (!session) {
      const now = Date.now();
      if (String(process.env.SYSCOM_LNS_LOG_NO_SESSION || '').trim() === '0') {
        return false;
      }
      const k = micFailStreakKey(gatewayUserId, devAddrHex);
      const hint = supersededDevAddrHint.get(k);
      const hintOk = hint && hint.exp > now && hint.devEui;
      const intervalMs = hintOk ? 60_000 : guestNoSessionLogMs();
      const prev = dataUpNoSessionLogAt.get(k) || 0;
      const anyKey = String(gatewayUserId);
      const lastAny = dataUpNoSessionAnyLogAt.get(anyKey) || 0;
      const anyMs = dataUpNoSessionAnyLogMs();
      if (now - prev > intervalMs && now - lastAny >= anyMs) {
        dataUpNoSessionLogAt.set(k, now);
        dataUpNoSessionAnyLogAt.set(anyKey, now);
        console.warn(
          '[LNS] Data up sin sesión (DevAddr',
          devAddrHex,
          ').',
          hintOk
            ? `Ese DevAddr era de ${hint.devEui} antes del último join; el nodo puede tardar unos uplinks en usar el DevAddr nuevo del Join-Accept.`
            : 'Tráfico sin sesión en esta cuenta (otro nodo / otra red / DevAddr antiguo). No indica fallo del gateway si sus dispositivos ya ingieren bien.',
          'Sin sesión no hay telemetría.',
          `(Otros DevAddr sin sesión: máx. un aviso / ${Math.round(anyMs / 1000)}s; SYSCOM_LNS_LOG_NO_SESSION=0 silencia.)`
        );
      }
      return false;
    }
    const ownerUserId = session.userId;
    const wireFcnt16 = p.getFCnt();
    let fCntMSBytes = null;
    let fcnt32 = null;
    for (const msbTry of listFcntMsbCandidatesForMic(session.fcntUp, wireFcnt16)) {
      if (lora_packet.verifyMIC(p, session.nwkSKey, undefined, msbTry)) {
        fCntMSBytes = msbTry;
        fcnt32 = fcnt32FromMsbAndWireLo(msbTry, wireFcnt16);
        const primary = resolveFcnt32ForMic(session.fcntUp, wireFcnt16);
        if (msbTry.toString('hex') !== primary.fCntMSBytes.toString('hex')) {
          console.log(
            '[LNS] MIC OK tras resync FCnt MSB (DevAddr',
            devAddrHex,
            'wireFCnt',
            wireFcnt16,
            '→ fcnt32',
            fcnt32,
            ')'
          );
        }
        break;
      }
    }
    if (!fCntMSBytes) {
      const mk = micFailStreakKey(ownerUserId, devAddrHex);
      const now = Date.now();
      const micLogMs = micDataInvalidLogMs();
      const lastMic = micDataInvalidLogAt.get(mk) || 0;
      if (now - lastMic >= micLogMs) {
        micDataInvalidLogAt.set(mk, now);
        console.warn(
          `[LNS] MIC datos inválido DevAddr ${devAddrHex} dev_eui ${session.devEui} wireFCnt ${wireFcnt16} ` +
            '(las claves NwkSKey de esta cuenta no verifican esta trama). Causas frecuentes: ' +
            '(1) Milesight ToolBox en LoRaWAN 1.1 — este LNS solo calcula MIC de datos como 1.0.x; use 1.0.2 o 1.0.3 en el WS101. ' +
            '(2) Misma DevAddr en aire por otra red (paquete ajeno). ' +
            '(3) Sesión desfasada: «Reiniciar sesión LoRaWAN» + join limpio y AppKey/JoinEUI iguales en app y en el nodo. ' +
            'La sesión no se borra sola. Log cada ~' +
            `${Math.round(micLogMs / 1000)} s (SYSCOM_LNS_MIC_FAIL_LOG_MS).`
        );
      }
      recordMicFailureAndMaybePurgeSession(ownerUserId, devAddrHex, session.devEui);
      return false;
    }
    clearMicFailStreak(ownerUserId, devAddrHex);

    if (session.fcntUp >= 0) {
      const prev = session.fcntUp >>> 0;
      if (fcnt32 < prev) {
        console.warn('[LNS] FCnt retrocede, se ignora', prev, '→', fcnt32);
        return false;
      }
    }

    let plain = Buffer.alloc(0);
    try {
      const port = p.getFPort();
      if (port != null && (port > 0 || p.FRMPayload.length > 0)) {
        plain = lora_packet.decrypt(p, session.appSKey, session.nwkSKey, fCntMSBytes) || Buffer.alloc(0);
      }
    } catch (e) {
      console.warn('[LNS] decrypt:', e.message);
      return false;
    }

    const fPort = p.getFPort();
    if (fPort === 0 && plain.length >= 5) {
      const ps = tryParsePingSlotInfoAns(plain);
      if (ps) {
        store.lnsPatchClassBFromMac(ownerUserId, session.devEui, ps.periodicity, ps.dr);
        console.log('[LNS] PingSlotInfoAns → periodicity=', ps.periodicity, 'dr=', ps.dr, 'dev=', session.devEui);
      }
    }

    const duplicateFcnt = isRetransmittedUplinkFcnt(session.fcntUp, fcnt32);
    if (session.fcntUp >= 0 && !duplicateFcnt) {
      const prev = session.fcntUp >>> 0;
      const delta = fcnt32 - prev;
      if (delta > 16384) {
        console.warn('[LNS] FCnt sospechoso (salto grande), se acepta igual:', prev, '→', fcnt32);
      }
    }

    const devEui = session.devEui;
    /**
     * El equipo ya se eliminó del alta, pero la sesión LNS seguía viva: cada uplink
     * reencolaba el downlink y la UI volvía a mostrar «ventana RX del medidor».
     */
    if (typeof store.userDeviceExistsForDevEui === 'function' && !store.userDeviceExistsForDevEui(devEui)) {
      try {
        if (typeof store.lnsDropRadioStateForDevEui === 'function') {
          store.lnsDropRadioStateForDevEui(devEui);
        }
      } catch (eDrop) {
        console.warn('[LNS] no se pudo soltar la sesión del dispositivo eliminado:', eDrop && eDrop.message);
      }
      console.log('[LNS] Dispositivo eliminado; se ignora uplink y no se avisa downlink →', devEui);
      return true;
    }
    const ud =
      store.getUserDevice(ownerUserId, devEui) ||
      store.getUserDeviceByDevEuiNorm(ownerUserId, devEui) ||
      store.listUserDevices(ownerUserId).find((d) => d.devEUI === devEui);
    const telemetryDeviceId = ud && ud.deviceId ? ud.deviceId : devEui;
    const displayName = ud ? ud.displayName : devEui;

    session.fcntUp = fcnt32;
    session.lastGatewayEui = gatewayEuiNorm;
    session.lastRxTmst = rxpk.tmst != null ? Number(rxpk.tmst) : null;
    noteGwRxActivity(ownerUserId, gatewayEuiNorm, session.lastRxTmst);
    session.lastRxFreq = rxpk.freq != null ? Number(rxpk.freq) : null;
    session.lastRxDatr = rxpk.datr != null ? String(rxpk.datr) : '';
    session.lastRxCodr = rxpk.codr != null ? String(rxpk.codr) : '';
    session.lastRxRfch = rxpk.rfch != null ? Number(rxpk.rfch) : null;
    session.lastUplinkWallMs = Date.now();
    noteClassCGatewayQuiet(
      ownerUserId,
      gatewayEuiNorm,
      Date.now() + classCGatewayQuietMs(session)
    );
    const uplinkAdr = typeof p.getFCtrlADR === 'function' && p.getFCtrlADR();
    const uplinkSnr = rxpk && rxpk.lsnr != null ? Number(rxpk.lsnr) : null;
    const uplinkConfirmed = p.isConfirmed() && p.getDir() === 'up';
    session.pendingMacAck = uplinkConfirmed || session.pendingMacAck;

    const hadAwaitingDlAck = session.awaitingConfirmedDlAck === true;
    const macAckForDownlink = p.getDir() === 'up' && Boolean(p.getFCtrlACK());
    if (macAckForDownlink && hadAwaitingDlAck) {
      store.lnsClearAwaitingConfirmedDeviceAck(ownerUserId, devEui);
      insertUiEvent(
        ownerUserId,
        devEui,
        'downlink_device_acked',
        JSON.stringify({ fCntUplink: fcnt32, devAddr: devAddrHex })
      );
    }

    store.lnsUpdateSessionAfterUplink(devEui, session);

    if (typeof store.lnsCancelPendingJoinAcceptsForDevEui === 'function') {
      try {
        const droppedJa = store.lnsCancelPendingJoinAcceptsForDevEui(devEui);
        if (droppedJa > 0) {
          console.log('[LNS] Join-Accept pendiente descartado (uplink de datos) →', devEui, droppedJa);
        }
      } catch {
        /* ignore */
      }
    }

    /**
     * Misma trama (otra pasarela o reintento LoRaWAN confirmado, típico cada ~5–10 s).
     * No crea historial ni vuelve a meter un downlink de aplicación en RX1: eso mantenía
     * al medidor despierto. Solo se confirma el uplink para que vuelva a dormir.
     */
    if (duplicateFcnt) {
      console.warn('[LNS] Duplicado FCnt (reemisión); sin historial ni downlink de aplicación', fcnt32, devEui);
      const macOnRetry = macAnswerForUplink(p, fPort, plain, uplinkSnr);
      if (macOnRetry || session.pendingMacAck) {
        try {
          const ackSent = enqueueClassAMacDownlink(ownerUserId, devEui, macOnRetry, { adr: uplinkAdr });
          if (ackSent && ackSent.macAckIncluded) session.pendingMacAck = false;
          if (ackSent && ackSent.fCnt != null) session.fcntDown = ackSent.fCnt;
          store.lnsUpdateSessionAfterUplink(devEui, session);
          console.log(
            '[LNS] RX1 de reemisión',
            macOnRetry ? `MAC ${macOnRetry.toString('hex')}` : 'ACK',
            '→',
            devEui
          );
        } catch (eAck) {
          console.warn('[LNS] ACK MAC en reemisión no enviado:', eAck && eAck.message ? eAck.message : eAck);
        }
      }
      /** La reemisión prueba que el nodo sigue en radio. Sin esto, a los 40 min el listado pasa a desconectado. */
      try {
        if (typeof store.touchLastTelemetryTimestamp === 'function') {
          store.touchLastTelemetryTimestamp(
            ownerUserId,
            telemetryDeviceId,
            displayName,
            { connectStatus: 'online', devEUI: devEui, fCnt: fcnt32 },
            Date.now(),
            { skipAutomation: true }
          );
        }
      } catch (eSeen) {
        console.warn('[LNS] reemisión sin actualizar Visto:', eSeen && eSeen.message ? eSeen.message : eSeen);
      }
      return true;
    }

    /**
     * Clase A: RX1 es única. No mezclar HEX de válvula con DeviceTimeAns/FOpts:
     * el medidor ACK'ea 0x94 pero no actúa el motor si el despertar fue MAC (FPort 0).
     * Válvula solo en uplink de aplicación (FPort ≥ 1). FPort 0 → solo DeviceTimeAns.
     */
    let twDecoded = null;
    try {
      if (timewaveWaterMeter.looksLikeTimewaveFrame(plain)) {
        twDecoded = timewaveWaterMeter.decodeFrame(plain);
      }
    } catch {
      twDecoded = null;
    }
    dropStickyTimewaveIfValveConfirmed(ownerUserId, devEui, twDecoded || plain);
    const isAppUplink = Number(fPort) >= 1;
    if (isAppUplink && twDecoded) {
      queueFreshTimewaveCloseIfNeeded(ownerUserId, devEui, twDecoded);
    }
    /** DeviceTimeAns + LinkCheckAns en la misma trama. Milesight manda LinkCheckReq en FPort 0; un segundo PULL_RESP llega tarde y el nodo se reinicia. */
    const macAnswer = macAnswerForUplink(p, fPort, plain, uplinkSnr);
    const macFOpts = macAnswer && macAnswer.length > 0 && macAnswer.length <= 15 ? macAnswer : null;
    const peekValve =
      typeof store.lnsPeekOldestDeferredAppDownlink === 'function'
        ? store.lnsPeekOldestDeferredAppDownlink(ownerUserId, devEui)
        : null;
    const queuedIsTimewaveValve = Boolean(
      peekValve && timewaveWaterMeter.isStickyTimewaveValveHex(peekValve.payloadHex)
    );
    const allowValveFlush =
      isAppUplink &&
      queuedIsTimewaveValve &&
      canFlushTimewaveValveOnAppUplink(ownerUserId, devEui);
    /** FPort 0 es la ventana del LinkCheckReq. Un HEX de aplicación ahí deja al sensor sin LinkCheckAns. */
    const allowOtherAppFlush =
      isAppUplink && Boolean(peekValve) && (!queuedIsTimewaveValve || allowValveFlush);
    let flushed = null;
    if (allowOtherAppFlush && peekValve) {
      if (queuedIsTimewaveValve && !allowValveFlush) {
        console.warn(
          '[LNS] Cierre Timewave no se reenvía en este uplink (límite FPort 2 / sesión) →',
          devEui
        );
      } else {
        flushed = tryFlushOneDeferredAppDownlinkAfterUplink(ownerUserId, devEui, false, {
          ...(macFOpts ? { macFOpts } : {}),
          adr: uplinkAdr,
        });
        if (flushed && queuedIsTimewaveValve) noteTimewaveValveAppFlush(ownerUserId, devEui);
        if (flushed && flushed.macAckIncluded) session.pendingMacAck = false;
        if (flushed && flushed.fCnt != null) session.fcntDown = flushed.fCnt;
      }
    }
    /**
     * Uplink confirmado: ACK en RX1. Si el flush del HEX falló, reintentar el comando
     * (no mandar ACK FPort 0: esa ventana es única y el medidor no oiría la válvula).
     */
    const valveFlushSuppressed = queuedIsTimewaveValve && !allowValveFlush;
    if (!flushed && session.pendingMacAck && isAppUplink && allowOtherAppFlush) {
      const stillQueued =
        typeof store.lnsPeekOldestDeferredAppDownlink === 'function' &&
        Boolean(store.lnsPeekOldestDeferredAppDownlink(ownerUserId, devEui));
      if (stillQueued) {
        flushed = tryFlushOneDeferredAppDownlinkAfterUplink(ownerUserId, devEui, false, {
          ...(macFOpts ? { macFOpts } : {}),
          adr: uplinkAdr,
        });
        if (flushed && queuedIsTimewaveValve) noteTimewaveValveAppFlush(ownerUserId, devEui);
        if (flushed && flushed.macAckIncluded) session.pendingMacAck = false;
        if (flushed && flushed.fCnt != null) session.fcntDown = flushed.fCnt;
      }
    }
    let macAnsSent = false;
    if (!flushed && macAnswer) {
      try {
        const macSent = enqueueClassAMacDownlink(ownerUserId, devEui, macAnswer, { adr: uplinkAdr });
        macAnsSent = true;
        if (macSent && macSent.macAckIncluded) session.pendingMacAck = false;
        if (macSent && macSent.fCnt != null) session.fcntDown = macSent.fCnt;
        console.log('[LNS] MAC en RX1', macAnswer.toString('hex'), '→', devEui);
      } catch (eTime) {
        console.warn('[LNS] MAC de RX1 no enviado:', eTime && eTime.message ? eTime.message : eTime);
      }
    }
    if (
      shouldSendMacAckOnlyAfterUplink({
        flushed,
        deferredStillQueued: Boolean(
          typeof store.lnsPeekOldestDeferredAppDownlink === 'function' &&
            store.lnsPeekOldestDeferredAppDownlink(ownerUserId, devEui)
        ),
        pendingMacAck: session.pendingMacAck,
        macAnsSent,
        suppressQueuedFlush: valveFlushSuppressed,
      })
    ) {
      try {
        const ackSent = enqueueClassAMacDownlink(ownerUserId, devEui, null, { adr: uplinkAdr });
        if (ackSent && ackSent.macAckIncluded) session.pendingMacAck = false;
        if (ackSent && ackSent.fCnt != null) session.fcntDown = ackSent.fCnt;
        console.log('[LNS] ACK MAC (sin payload de app) tras uplink confirmado →', devEui);
      } catch (eAck) {
        console.warn('[LNS] ACK MAC no enviado:', eAck && eAck.message ? eAck.message : eAck);
      }
    }

    try {
      syncDeviceTemplateFromCatalog(store, telemetryDeviceId, ud, ownerUserId);
    } catch (eSync) {
      console.warn('[LNS] syncDeviceTemplateFromCatalog (uplink):', eSync.message);
    }

    const radioUp = radioMetaFromRxpk(rxpk);
    /** No expandir `session` aquí: incluye NwkSKey/AppSKey (Buffer) y userId; al JSON.parse en BD aparecen como `appSKey.data` y todas las cuentas veían las mismas claves en selectores. */
    saveIngestEntry(ownerUserId, {
      deviceId: telemetryDeviceId,
      deviceName: displayName,
      devEUI: devEui,
      fCnt: fcnt32,
      properties: {
        devEUI: devEui,
        devAddr: devAddrHex,
        fCnt: fcnt32,
        fcntUp: session.fcntUp,
        fcntDown: session.fcntDown,
        fPort: p.getFPort(),
        payload_hex: plain.toString('hex').toUpperCase(),
        gateway_id: gatewayEuiNorm,
        deviceClass: session.deviceClass,
        lastUplinkWallMs: session.lastUplinkWallMs,
        lastRxTmst: session.lastRxTmst,
        lastRxFreq: session.lastRxFreq,
        lastRxDatr: session.lastRxDatr,
        lastRxCodr: session.lastRxCodr,
        lastRxRfch: session.lastRxRfch,
        classBPingPeriodicity: session.classBPingPeriodicity,
        classBDataRate: session.classBDataRate,
        rxDelaySec: session.rxDelaySec,
        pendingMacAck: session.pendingMacAck,
        awaitingConfirmedDlAck: session.awaitingConfirmedDlAck,
        ...radioUp,
        connectStatus: 'online',
        /** No copiar `session.deviceClass`: fija «A» y tapa `lorawan_class` del decoder Milesight (p. ej. «Class C»). */
        last_update: Date.now(),
      },
    });

    return true;
  }

  /**
   * Tras un uplink, envía UN downlink de aplicación diferido (clase A: una ventana RX).
   * El HEX TimeWave ya se reescribió al encolar; aquí solo se confirma el n.º con la última telemetría
   * (sin recorrer historial: eso retrasaba RX1 y el comando de válvula nunca salía).
   */
  function tryFlushOneDeferredAppDownlinkAfterUplink(userId, devEui, skipBecauseLinkCheckQueued, extraOpts) {
    if (skipBecauseLinkCheckQueued) return null;
    if (typeof store.lnsPeekOldestDeferredAppDownlink !== 'function') return null;
    const row = store.lnsPeekOldestDeferredAppDownlink(userId, devEui);
    if (!row) return null;
    let buf;
    try {
      buf = Buffer.from(row.payloadHex, 'hex');
    } catch {
      store.lnsDeleteDeferredAppDownlinkById(row.id);
      console.warn('[LNS] deferred app downlink: hex inválido, descartado id=', row.id);
      return null;
    }
    if (!buf.length) {
      store.lnsDeleteDeferredAppDownlinkById(row.id);
      return null;
    }
    let flushBuf = buf;
    let flushFPort = row.fPort;
    let flushHex = row.payloadHex;
    if (timewaveWaterMeter.looksLikeTimewaveHex(row.payloadHex)) {
      try {
        const ud =
          (typeof store.getUserDeviceByDevEuiNorm === 'function'
            ? store.getUserDeviceByDevEuiNorm(userId, devEui)
            : null) ||
          store.getUserDevice(userId, devEui);
        const deviceId = ud && ud.deviceId ? ud.deviceId : devEui;
        const latest = store.getLatestForDevice(userId, deviceId);
        const latestProps =
          latest?.properties && typeof latest.properties === 'object' ? latest.properties : {};
        const twCtx = timewaveWaterMeter.resolveTimewaveContextFromSources({
          latestProps,
          historyPropsList: [],
          deviceSerialHex: ud?.deviceSerialHex,
        });
        if (twCtx.meter) {
          const rewritten = timewaveWaterMeter.rewriteDownlinkHex(row.payloadHex, twCtx.meter);
          if (rewritten) {
            flushHex = rewritten;
            flushBuf = Buffer.from(rewritten, 'hex');
          }
        }
      } catch (eTw) {
        console.warn('[LNS] Timewave repair en flush diferido:', eTw && eTw.message ? eTw.message : eTw);
      }
    }
    const queuedCount =
      typeof store.lnsCountDeferredAppDownlinks === 'function'
        ? store.lnsCountDeferredAppDownlinks(userId, devEui)
        : 1;
    const macFOpts =
      extraOpts && Buffer.isBuffer(extraOpts.macFOpts) && extraOpts.macFOpts.length
        ? extraOpts.macFOpts
        : null;
    const flushOpts = {
      confirmed: row.confirmed,
      delayMs: 0,
      priority: classAUplinkFlushPriority(row.priority),
      deviceClass: row.deviceClass || 'A',
      gatewayEui: row.gatewayEui && row.gatewayEui.length === 16 ? row.gatewayEui : undefined,
      skipTxAckTrack: true,
      fPending: queuedCount > 1,
      fromUplinkFlush: true,
      ...(macFOpts ? { macFOpts } : {}),
      ...(extraOpts && Object.prototype.hasOwnProperty.call(extraOpts, 'adr') ? { adr: Boolean(extraOpts.adr) } : {}),
    };
    try {
      let sent;
      try {
        sent = enqueueAppDownlink(userId, devEui, flushFPort, flushBuf, flushOpts);
      } catch (eFirst) {
        const cFirst = eFirst && eFirst.code ? String(eFirst.code) : '';
        if (cFirst === 'DOWNLINK_IN_FLIGHT') {
          try {
            if (typeof store.lnsPruneAbandonedTrackedAppDownlinksForDev === 'function') {
              store.lnsPruneAbandonedTrackedAppDownlinksForDev(userId, devEui);
            }
          } catch {
            /* ignore */
          }
          sent = enqueueAppDownlink(userId, devEui, flushFPort, flushBuf, flushOpts);
        } else {
          throw eFirst;
        }
      }
      store.lnsDeleteDeferredAppDownlinkById(row.id);
      if (typeof store.markDownlinkLogFlushedByPendingId === 'function') {
        try {
          store.markDownlinkLogFlushedByPendingId(userId, row.id, {
            fPort: flushFPort,
            payloadHex: flushHex,
          });
        } catch (eLog) {
          console.warn('[LNS] mark downlink log flushed:', eLog.message);
        }
      }
      if (row.userId && String(row.userId) !== String(userId)) {
        console.log(
          '[LNS] Downlink diferido enviado tras uplink →',
          devEui,
          'fPort',
          flushFPort,
          'cola id',
          row.id,
          'encolado_por',
          row.userId,
          'sesión',
          userId
        );
      } else {
        console.log('[LNS] Downlink diferido enviado tras uplink →', devEui, 'fPort', flushFPort, 'cola id', row.id);
      }
      return sent || { ok: true };
    } catch (e) {
      const c = e && e.code ? String(e.code) : '';
      if (
        c === 'DOWNLINK_IN_FLIGHT' ||
        c === 'CLASS_A_RX_WINDOW_CLOSED' ||
        c === 'CLASS_A_MISSING_GATEWAY_TMST' ||
        c === 'NO_GATEWAY'
      ) {
        console.warn(
          '[LNS] deferred flush aplazado (se conserva en cola):',
          c,
          e.message,
          'dev=',
          devEui,
          'id=',
          row.id
        );
        return null;
      }
      console.warn('[LNS] deferred flush falló, se conserva en cola:', e.message, c, 'id=', row.id);
      return null;
    }
  }

  function processRxpk(userId, gatewayEuiNorm, rxpk) {
    if (!rxpk || !rxpk.data) return false;
    let pkt;
    try {
      pkt = lora_packet.fromWire(Buffer.from(rxpk.data, 'base64'));
    } catch (e) {
      return false;
    }

    if (pkt.isJoinRequestMessage()) {
      return processJoin(userId, gatewayEuiNorm, pkt, rxpk);
    }

    if (pkt.isDataMessage() && pkt.getDir() === 'up') {
      return processDataUp(userId, gatewayEuiNorm, pkt, rxpk);
    }

    return false;
  }

  function processPushJson(userId, gatewayMac8, jsonObj) {
    /** Misma normalización que la cola PULL_RESP: EUI del alta del usuario o, si no hay fila, MAC8 del wire. */
    const gatewayEuiNorm = String(
      store.getLorawanGatewayEuiNormForUser(userId, gatewayMac8) || gatewayMac8.toString('hex').toLowerCase()
    )
      .replace(/[^0-9a-fA-F]/g, '')
      .toLowerCase();

    if (jsonObj && jsonObj.txpk_ack && typeof jsonObj.txpk_ack === 'object') {
      console.warn(
        '[LNS] PUSH_DATA contiene `txpk_ack` (no estándar GWMP). El UG65 envía ACK en **GW_TX_ACK** (UDP 0x05), no dentro del JSON de PUSH. Ignorado:',
        JSON.stringify(jsonObj.txpk_ack)
      );
    }

    const list = Array.isArray(jsonObj.rxpk) ? jsonObj.rxpk : [];
    let any = false;
    for (const rxpk of list) {
      if (processRxpk(userId, gatewayEuiNorm, rxpk)) any = true;
    }

    if (!any) {
      runLegacyUplink(userId, jsonObj);
      return false;
    }

    const legacyBody = { ...jsonObj };
    if (legacyBody.rxpk) {
      legacyBody.rxpk = legacyBody.rxpk.filter((pk) => {
        try {
          const p = lora_packet.fromWire(Buffer.from(pk.data, 'base64'));
          return !(p.isJoinRequestMessage() || (p.isDataMessage() && p.getDir() === 'up'));
        } catch {
          return true;
        }
      });
      if (legacyBody.rxpk.length === 0) delete legacyBody.rxpk;
    }

    if (legacyBody.stat || (legacyBody.rxpk && legacyBody.rxpk.length)) {
      runLegacyUplink(userId, legacyBody);
    }
    return true;
  }

  /**
   * Alinea el EUI guardado en sesión con el de `lorawan_gateways` del usuario (16 hex),
   * para que la cola `lorawan_lns_downlink.gateway_eui` coincida con `lnsDequeuePullResp` tras PULL_DATA.
   */
  function resolveQueueGatewayEui(userId, gatewayEui16Raw) {
    const s = String(gatewayEui16Raw || '')
      .replace(/[^0-9a-fA-F]/g, '')
      .toLowerCase();
    if (s.length !== 16) return s;
    try {
      const mac = Buffer.from(s, 'hex');
      if (mac.length !== 8) return s;
      const userGw = store.getLorawanGatewayEuiNormForUser(userId, mac);
      return userGw ? String(userGw).replace(/[^0-9a-fA-F]/g, '').toLowerCase() : s;
    } catch {
      return s;
    }
  }

  /**
   * @param {{ delayMs?: number, confirmed?: boolean, priority?: number, skipTxAckTrack?: boolean, deviceClass?: string, gatewayEui?: string, fPending?: boolean, fromUplinkFlush?: boolean }} [opts]
   */
  function enqueueAppDownlink(userId, devEuiNorm16, fPort, payloadBuf, opts) {
    const opt = opts || {};
    const session = store.lnsGetSessionByDevEui(userId, devEuiNorm16);
    if (!session) {
      const err = new Error('Dispositivo sin sesión LoRaWAN (haga OTAA primero)');
      err.code = 'NO_SESSION';
      throw err;
    }
    const gwOverride =
      opt.gatewayEui != null && String(opt.gatewayEui).trim() !== ''
        ? String(opt.gatewayEui)
            .replace(/[^0-9a-fA-F]/g, '')
            .toLowerCase()
        : '';
    let gwRaw = gwOverride || session.lastGatewayEui;
    if (!gwRaw) {
      const err = new Error('Sin gateway visto aún para downlink');
      err.code = 'NO_GATEWAY';
      throw err;
    }
    const gatewayQueueEui = resolveQueueGatewayEui(userId, gwRaw);
    if (gwOverride && gatewayQueueEui.length === 16) {
      try {
        store.lnsPatchSessionLastGateway(userId, devEuiNorm16, gatewayQueueEui);
      } catch {
        /* ignore */
      }
    }

    try {
      if (typeof store.lnsPruneStaleAppDownlinkTxAckInflight === 'function') {
        store.lnsPruneStaleAppDownlinkTxAckInflight();
      }
    } catch (e) {
      console.warn('[LNS] prune TX_ACK silencioso:', e.message);
    }
    const pruned = store.lnsPruneAbandonedTrackedAppDownlinksForDev(userId, devEuiNorm16);
    if (pruned > 0) {
      console.log('[LNS] Cola downlink app obsoleta eliminada:', pruned, 'dev_eui', devEuiNorm16);
    }

    const gwRow = store.lnsGetGatewayByEui(userId, gatewayQueueEui);
    const gwBand = gwRow ? String(gwRow.frequencyBand || '').trim() : '';

    const cls = resolveDownlinkDeviceClassForLns(store, userId, devEuiNorm16, {
      explicitClass: opt.deviceClass,
      sessionClass: session.deviceClass,
    });
    const nextDown = session.fcntDown < 0 ? 0 : (session.fcntDown + 1) % 65536;
    const skipTrack = Boolean(opt.skipTxAckTrack);
    const useTrack =
      !skipTrack && txAckTrackingEnabled() && appDownlinkTxAckWanted(cls);
    if (useTrack && store.lnsHasTrackedDownlinkPendingForDev(userId, devEuiNorm16)) {
      const err = new Error(
        'Downlink anterior pendiente de confirmación del gateway; inténtelo de nuevo en unos segundos.'
      );
      err.code = 'DOWNLINK_IN_FLIGHT';
      throw err;
    }
    const macAck = Boolean(session.pendingMacAck) || Boolean(opt.ackOnly);
    const mType = opt.confirmed ? 'Confirmed Data Down' : 'Unconfirmed Data Down';
    const ackOnly = Boolean(opt.ackOnly);
    const macFOpts =
      !ackOnly && opt.macFOpts && Buffer.isBuffer(opt.macFOpts) && opt.macFOpts.length > 0 && opt.macFOpts.length <= 15
        ? opt.macFOpts
        : null;
    const downFields = {
      MType: mType,
      DevAddr: Buffer.from(session.devAddr, 'hex'),
      /**
       * El bit ADR de la bajada copia el del uplink (Datacake / ChirpStack).
       * Forzarlo en 1 enciende ADR en un clase A que lo trae apagado: sin LinkADRReq
       * el nodo cambia de canal y deja de caer en el gateway. Sin uplink reciente se mantiene en 1.
       */
      FCtrl: {
        ADR: opt.adr != null ? Boolean(opt.adr) : true,
        ACK: macAck,
        FPending: Boolean(opt.fPending),
      },
      FCnt: nextDown,
      FPort: ackOnly ? 0 : fPort,
      payload: ackOnly ? Buffer.alloc(0) : payloadBuf,
    };
    if (macFOpts) downFields.FOpts = macFOpts;
    const down = lora_packet.fromFields(downFields, session.appSKey, session.nwkSKey, null);
    const phy = down.getPHYPayload();
    if (!useTrack) {
      store.lnsSetFcntDown(userId, devEuiNorm16, nextDown);
      session.fcntDown = nextDown;
      if (opt.confirmed) {
        store.lnsMarkAwaitingConfirmedDeviceAck(userId, devEuiNorm16);
      }
    }

    const gwBandU = gwBand.toUpperCase();
    const r2Stub = rx2Defaults(isUs915Plan({ band: gwBandU }, null));
    const gwTmstBase = resolveTmstBaseForGw(userId, gatewayQueueEui, session.lastRxTmst);
    const sessionTmst =
      session.lastRxTmst != null && Number(session.lastRxTmst) > 0 ? Number(session.lastRxTmst) >>> 0 : 0;
    /**
     * Clase A/B escucha solo tras SU uplink. El último `tmst` del concentrador puede ser otro nodo
     * (clase C en el mismo UG65) y desplaza RX1 → el ACK no llega y el nodo retransmite la misma trama.
     */
    const tmstBase = cls === 'C' ? gwTmstBase : sessionTmst || gwTmstBase;
    const rxpkStub = {
      tmst: tmstBase || 0,
      freq: session.lastRxFreq || r2Stub.freq,
      datr: session.lastRxDatr || r2Stub.datr,
      codr: session.lastRxCodr || '4/5',
      rfch: session.lastRxRfch != null ? session.lastRxRfch : 0,
    };

    const rxDelaySec = resolveClassARxDelaySec(session, gwBandU);
    let useImme = false;
    let notBeforeMs = 0;
    let classAWindow = 'RX1';
    let classCOnRx1 = false;

    if (cls === 'C') {
      const extraDelay =
        opt.delayMs != null && Number.isFinite(Number(opt.delayMs)) ? Math.max(0, Number(opt.delayMs)) : 0;
      const elapsed =
        session.lastUplinkWallMs == null
          ? Number.POSITIVE_INFINITY
          : Date.now() - Number(session.lastUplinkWallMs);
      const rx1Open =
        sessionTmst > 0 &&
        classARxStillOpen(elapsed, rxDelaySec, {
          windowMode: 'RX1',
          rx2AfterRx1Sec: getRx2AfterRx1Sec(),
          slackMs: envInt('SYSCOM_LNS_CLASS_A_TX_SLACK_MS', 300),
        });
      if (rx1Open) {
        /**
         * El nodo clase C está en SU RX1 (misma frecuencia/DR que un ACK de clase A).
         * Ahí sí oye el apagado. Un `imme` en esos 5 s lo rechaza el UG65 con TOO_EARLY.
         */
        classCOnRx1 = true;
        useImme = false;
        classAWindow = 'RX1';
        notBeforeMs = Date.now() + extraDelay;
        rxpkStub.tmst = sessionTmst;
      } else {
        useImme = true;
        const quietAfterThis =
          session.lastUplinkWallMs != null
            ? Number(session.lastUplinkWallMs) + classCGatewayQuietMs(session)
            : 0;
        notBeforeMs = Math.max(Date.now() + extraDelay, quietAfterThis);
      }
    } else if (cls === 'B') {
      useImme = false;
      const strictB = String(process.env.SYSCOM_LNS_CLASS_B_STRICT_PING || '').trim() === '1';
      const pB = session.classBPingPeriodicity;
      if (strictB && (pB == null || pB < 0 || pB > 7)) {
        const err = new Error(
          'Downlink clase B: periodicidad de ping desconocida (falta PingSlotInfoAns en uplink MAC). ' +
            'Espere a que el dispositivo envíe PingSlotInfoAns o use SYSCOM_LNS_CLASS_B_STRICT_PING=0 para programación heurística.'
        );
        err.code = 'CLASS_B_PING_SLOT_UNKNOWN';
        throw err;
      }
      if (opt.delayMs != null && Number.isFinite(Number(opt.delayMs))) {
        notBeforeMs = Date.now() + Math.max(0, Number(opt.delayMs));
      } else {
        notBeforeMs = estimateClassBNotBeforeMs(session);
      }
      const tmstB =
        session.lastRxTmst != null &&
        Number.isFinite(Number(session.lastRxTmst)) &&
        Number(session.lastRxTmst) > 0;
      if (!tmstB) {
        const err = new Error(
          'Downlink clase B: hace falta un uplink reciente con `rxpk.tmst` del gateway para programar el `txpk`.'
        );
        err.code = 'CLASS_B_MISSING_GATEWAY_TMST';
        throw err;
      }
    } else {
      useImme = false;
      const tmstOk =
        session.lastRxTmst != null &&
        Number.isFinite(Number(session.lastRxTmst)) &&
        Number(session.lastRxTmst) > 0;
      if (!tmstOk) {
        const err = new Error(
          'Downlink clase A: el gateway no aportó `tmst` en el último uplink; no se puede programar RX1/RX2 (no se usa `imme`). ' +
            'Compruebe el packet forwarder Semtech y que `rxpk.tmst` llegue en PUSH_DATA.'
        );
        err.code = 'CLASS_A_MISSING_GATEWAY_TMST';
        throw err;
      }
      /** Tras un uplink acabamos de fijar tmst; no revalidar el reloj de pared (SQLite/reload podía cerrar RX1 y dejar la válvula en cola). */
      if (!opt.fromUplinkFlush) {
        const lastUplinkWall = session.lastUplinkWallMs;
        const now = Date.now();
        const elapsed = lastUplinkWall == null ? Number.POSITIVE_INFINITY : now - lastUplinkWall;
        const maxAgeMs = classARx1WindowMs();
        const stillOpen = classARxStillOpen(elapsed, rxDelaySec, {
          windowMode: classARxWindowMode(),
          rx2AfterRx1Sec: getRx2AfterRx1Sec(),
          slackMs: envInt('SYSCOM_LNS_CLASS_A_TX_SLACK_MS', 300),
        });
        if (lastUplinkWall == null || elapsed > maxAgeMs || !stillOpen) {
          const err = new Error(
            'Downlink clase A: no hay ventana RX abierta. El dispositivo solo recibe 1–5 s después de un uplink. ' +
              'El comando se encola y se transmitirá en el próximo despertar (no envíe el downlink después de forzar la subida).'
          );
          err.code = 'CLASS_A_RX_WINDOW_CLOSED';
          throw err;
        }
      }
      classAWindow = classARxWindowMode();
    }

    const gwForceImme =
      cls === 'C' &&
      typeof store.lnsGwForceClassCImme === 'function' &&
      store.lnsGwForceClassCImme(gatewayQueueEui);
    const classCScheduledTmst =
      cls === 'C' && !classCOnRx1 && classCUseGatewayTmst() && !gwForceImme && tmstBase > 0;
    if (classCUseGatewayTmst() && cls === 'C' && !gwForceImme && !(tmstBase > 0)) {
      console.warn(
        '[LNS] SYSCOM_LNS_CLASS_C_USE_GATEWAY_TMST=1 pero sin tmst de uplink en sesión; se usa imme para clase C. Tras un uplink con tmst válido se programará por tmst.'
      );
    }

    const pullObj = buildTxpk(phy, rxpkStub, {
      imme: useImme,
      classCScheduledTmst,
      rxDelaySec,
      classAWindow: (cls === 'A' || classCOnRx1) && !useImme ? classAWindow : 'RX1',
      band: gwBandU,
    });
    if (classCOnRx1) pullObj._syscomClassCRx1 = true;
    if (!ackOnly && payloadBuf && payloadBuf.length) {
      const appHex = payloadBuf.toString('hex').toLowerCase();
      /** Identidad de la acción para no encolar otra copia mientras esta siga pending/await_tx_ack. */
      pullObj._syscomAppAction = {
        fPort,
        payloadHex: appHex,
        devEui: devEuiNorm16,
      };
      if (cls !== 'C') {
        pullObj._syscomAppRestore = {
          fPort,
          payloadHex: appHex,
          deviceClass: cls,
          confirmed: Boolean(opt.confirmed),
          devEui: devEuiNorm16,
        };
      }
    }
    try {
      const tx = pullObj && pullObj.txpk;
      if (tx && String(process.env.SYSCOM_LNS_LOG_DOWNLINK_SCHEDULE || '').trim() === '1') {
        console.log('[LNS] txpk programado', {
          devEui: devEuiNorm16,
          deviceClass: cls,
          imme: Boolean(tx.imme),
          tmst: tx.tmst != null ? tx.tmst : null,
          rxDelaySec,
          classARxWindow: cls === 'A' && !useImme ? classAWindow : null,
          lastRxTmst: session.lastRxTmst,
          gwLastRxTmst: tmstBase,
          freq: tx.freq,
          rfch: tx.rfch,
          datr: tx.datr,
        });
      }
    } catch {
      /* ignore log */
    }
    let dlPriority =
      opt.priority != null && Number.isFinite(Number(opt.priority))
        ? Math.max(0, Math.min(255, Math.floor(Number(opt.priority))))
        : appDownlinkDefaultPriority();
    if (opt.fromUplinkFlush && cls !== 'C') {
      dlPriority = classAUplinkFlushPriority(dlPriority);
    }
    if (classCOnRx1 && dlPriority < 200) dlPriority = 200;
    /**
     * Solo el `imme` de clase C espera a que cierren RX1/RX2 y respeta el hueco entre TX.
     * No volver a reservar aquí si ya se reservó: cada llamada suma `gap` y la cola se va al futuro.
     * RX1 de este mismo nodo sale ya: el `tmst` es el reloj del uplink, no un `imme`.
     */
    if (cls === 'C' && !classCOnRx1) {
      notBeforeMs = scheduleClassCNotBeforeMs(userId, gatewayQueueEui, notBeforeMs || Date.now());
    }

    const ackMeta = {
      devEui: devEuiNorm16,
      ...(useTrack
        ? {
            newFcnt: nextDown,
            prevFcnt: session.fcntDown,
            confirmedDown: Boolean(opt.confirmed),
          }
        : {}),
    };
    store.lnsEnqueuePullResp(userId, gatewayQueueEui, pullObj, notBeforeMs, dlPriority, ackMeta);
    if (useTrack) {
      storePendingDownlink(userId, gatewayQueueEui, devEuiNorm16, nextDown, getTxAckTimeoutMs());
    }

    if (macAck) {
      store.lnsClearPendingMacAck(userId, devEuiNorm16);
    }

    const txpkOut = pullObj && pullObj.txpk ? pullObj.txpk : null;
    const txImme = txpkOut && txpkOut.imme != null ? Boolean(txpkOut.imme) : useImme;
    const txScheduledTmst = Boolean(
      cls === 'C' && txpkOut && txpkOut.tmst != null && !txImme
    );

    return {
      ok: true,
      fPort,
      fCnt: nextDown,
      imme: txImme,
      txScheduledTmst,
      deviceClass: cls,
      gatewayEui: gatewayQueueEui,
      notBeforeMs,
      confirmedDown: Boolean(opt.confirmed),
      macAckIncluded: macAck,
      classARxWindow: cls === 'A' && !useImme ? classAWindow : null,
      priority: dlPriority,
      txAckPending: useTrack,
    };
  }

  /** Join-Accept OTAA (cualquier modelo / clase A|B|C): ventana RX1/RX2 del JR, nunca downlink clase C `imme`. */
  function parseJoinAcceptUpsertFromRow(row) {
    const js = row && row.joinSessionJson != null ? String(row.joinSessionJson).trim() : '';
    if (!js) return null;
    try {
      const jp = JSON.parse(js);
      return jp && jp.upsert ? jp.upsert : null;
    } catch {
      return null;
    }
  }

  function isJoinAcceptPullJson(pullObj) {
    return Boolean(pullObj && pullObj._syscomLnsKind === 'join_accept');
  }

  function isJoinAcceptPullRow(row) {
    if (!row) return false;
    if (row.joinSessionJson != null && String(row.joinSessionJson).trim()) return true;
    if (row.json) {
      try {
        const o = JSON.parse(row.json);
        if (isJoinAcceptPullJson(o)) return true;
      } catch {
        /* ignore */
      }
    }
    return Number(row.priority) === 255 && row.txNewFcnt == null && Boolean(row.txDevEui);
  }

  function sessionLikeFromJoinUpsert(upsert, fallbackUserId) {
    if (!upsert) return null;
    return {
      userId: upsert.userId || fallbackUserId,
      devEui: upsert.devEui,
      devAddr: upsert.devAddr,
      lastGatewayEui: upsert.lastGatewayEui,
      lastRxTmst: upsert.lastRxTmst,
      lastRxFreq: upsert.lastRxFreq,
      lastRxDatr: upsert.lastRxDatr,
      lastRxCodr: upsert.lastRxCodr,
      lastRxRfch: upsert.lastRxRfch,
      deviceClass: upsert.deviceClass || 'A',
      rxDelaySec: upsert.rxDelaySec != null ? upsert.rxDelaySec : 1,
      lastUplinkWallMs: upsert.lastUplinkWallMs,
    };
  }

  function resolveSessionForPullRefresh(row, devEui, joinAccept) {
    let sessionUserId = String(row.userId || '').trim();
    let session = store.lnsGetSessionByDevEui(sessionUserId, devEui);
    if (!session) {
      try {
        const r = store.db
          .prepare(
            `SELECT user_id FROM lorawan_lns_sessions WHERE dev_eui = ? ORDER BY datetime(updated_at) DESC LIMIT 1`
          )
          .get(devEui);
        if (r && r.user_id) {
          sessionUserId = String(r.user_id);
          session = store.lnsGetSessionByDevEui(sessionUserId, devEui);
        }
      } catch {
        /* ignore */
      }
    }
    if (!session && joinAccept) {
      session = sessionLikeFromJoinUpsert(parseJoinAcceptUpsertFromRow(row), sessionUserId);
    }
    return { session, sessionUserId };
  }

  function applyJoinAcceptTxpkSchedule(tx, session, tmstBase, rxpkStub, isUs) {
    const r2 = rx2Defaults(isUs);
    const omitCodr500 =
      String(process.env.SYSCOM_LNS_TXPK_OMIT_CODR_BW500 || '').trim() === '1' &&
      String(r2.datr || '').includes('BW500');
    const rxDelaySec = resolveClassARxDelaySec(session, isUs ? 'US915' : '');
    const win = classARxWindowMode();
    const prevTmst = tx.tmst != null ? Number(tx.tmst) : null;
    tx.imme = false;
    if (tmstBase > 0) {
      if (win === 'RX2') {
        const afterRx1Sec = getRx2AfterRx1Sec();
        const secOffset = rxDelaySec + afterRx1Sec;
        tx.tmst = (tmstBase + secOffset * 1_000_000) >>> 0;
        tx.freq = r2.freq;
        tx.datr = r2.datr;
      } else {
        tx.tmst = (tmstBase + classARx1DelayUs(rxDelaySec)) >>> 0;
        if (isUs) {
          tx.freq = getUs915Rx1Freq(Number(rxpkStub.freq));
          tx.datr = getUs915Rx1Datr(rxpkStub.datr);
        } else {
          tx.freq = Number(rxpkStub.freq);
          tx.datr = String(rxpkStub.datr || r2.datr);
        }
      }
      if (!omitCodr500) tx.codr = r2.codr;
      if (isUs) tx.rfch = us915DownlinkRfch(tx.freq, tx.rfch, process.env.SYSCOM_LNS_TX_RFCH_IMME_US915);
    } else if (Number.isFinite(prevTmst) && prevTmst > 0) {
      delete tx.imme;
      tx.tmst = prevTmst >>> 0;
    }
  }

  /**
   * Recalcula `tmst`/`imme` al enviar PULL_RESP (el `not_before_ms` de clase C retrasa la TX y deja tmst obsoleto).
   * @param {{ userId: string, json: string, txDevEui?: string, joinSessionJson?: string, priority?: number, txNewFcnt?: number|null }} row
   */
  function refreshPullRespJsonBeforeSend(row) {
    if (String(process.env.SYSCOM_LNS_PULL_TMST_REFRESH || '1').trim() === '0') {
      return row.json;
    }
    const devEui = row.txDevEui ? String(row.txDevEui).replace(/[^0-9a-fA-F]/g, '').toLowerCase() : '';
    if (devEui.length !== 16 || !row.json) return row.json;
    let pullObj;
    try {
      pullObj = JSON.parse(row.json);
    } catch {
      return row.json;
    }
    const tx = pullObj && pullObj.txpk;
    if (!tx || typeof tx !== 'object') return row.json;

    const joinAccept = isJoinAcceptPullRow(row) || isJoinAcceptPullJson(pullObj);
    const { session, sessionUserId } = resolveSessionForPullRefresh(row, devEui, joinAccept);
    if (!session) return row.json;

    const gwEui = session.lastGatewayEui
      ? resolveQueueGatewayEui(sessionUserId, session.lastGatewayEui)
      : '';
    const gwRow = gwEui ? store.lnsGetGatewayByEui(sessionUserId, gwEui) : null;
    const gwBandU = gwRow ? String(gwRow.frequencyBand || '').trim().toUpperCase() : '';
    const tmstBase = gwEui
      ? resolveTmstBaseForGw(sessionUserId, gwEui, session.lastRxTmst)
      : Number(session.lastRxTmst) > 0
        ? Number(session.lastRxTmst) >>> 0
        : 0;
    const rxpkStub = {
      tmst: tmstBase || 0,
      freq: session.lastRxFreq || rx2Defaults(isUs915Plan({ band: gwBandU }, null)).freq,
      datr: session.lastRxDatr || '',
      codr: session.lastRxCodr || '4/5',
      rfch: session.lastRxRfch != null ? session.lastRxRfch : 0,
    };
    const isUs = isUs915Plan({ band: gwBandU }, rxpkStub);
    const r2 = rx2Defaults(isUs);
    const omitCodr500 =
      String(process.env.SYSCOM_LNS_TXPK_OMIT_CODR_BW500 || '').trim() === '1' &&
      String(r2.datr || '').includes('BW500');

    const prevTmst = tx.tmst;
    const prevImme = Boolean(tx.imme);

    if (joinAccept) {
      /**
       * El Join-Accept debe anclarse al `tmst` del Join Request, no al último RX del gateway.
       * `resolveTmstBaseForGw` elige el RX más reciente del concentrador; con radio vecina / TTN
       * eso desplaza RX1 y el nodo nunca completa OTAA → listado «Solo join LoRaWAN».
       */
      const joinTmst = Number(session.lastRxTmst) > 0 ? Number(session.lastRxTmst) >>> 0 : 0;
      const joinRxpk = {
        ...rxpkStub,
        tmst: joinTmst || rxpkStub.tmst,
        freq: session.lastRxFreq != null ? session.lastRxFreq : rxpkStub.freq,
        datr: session.lastRxDatr || rxpkStub.datr,
      };
      applyJoinAcceptTxpkSchedule(tx, session, joinTmst, joinRxpk, isUs);
      if (String(process.env.SYSCOM_LNS_LOG_DOWNLINK_SCHEDULE || '').trim() === '1') {
        const changed = prevTmst !== tx.tmst || prevImme !== Boolean(tx.imme);
        if (changed) {
          console.log('[LNS] txpk Join-Accept refrescado (RX1/RX2 OTAA; independiente de clase del nodo)', {
            devEui,
            deviceClass: session.deviceClass,
            imme: Boolean(tx.imme),
            tmst: tx.tmst != null ? tx.tmst : null,
          });
        }
      }
      return JSON.stringify(pullObj);
    }

    const ud =
      store.getUserDeviceByDevEuiNorm(sessionUserId, devEui) ||
      (typeof store.getAnyUserDeviceByDevEuiNorm === 'function'
        ? store.getAnyUserDeviceByDevEuiNorm(devEui)
        : null);
    const cls = resolveDownlinkDeviceClassForLns(store, sessionUserId, devEui, {
      sessionClass: session.deviceClass,
      deviceId: ud?.deviceId || devEui,
      productModel: ud?.productModel,
    });

    const lastWall = gwEui
      ? gwLastUplinkWallMs(sessionUserId, gwEui, session.lastUplinkWallMs)
      : session.lastUplinkWallMs;
    const maxAge = envInt('SYSCOM_LNS_PULL_TMST_REFRESH_MAX_AGE_MS', 12000);
    const tmstStale = lastWall == null || Date.now() - Number(lastWall) > maxAge;
    const hasTmst = tmstBase > 0;
    /**
     * Clase A: anclar al `tmst` y al reloj de pared de ESTE uplink.
     * `tmstBase` / `lastWall` del gateway siguen al RX más reciente del concentrador (otro nodo).
     */
    const classATmst = Number(session.lastRxTmst) > 0 ? Number(session.lastRxTmst) >>> 0 : 0;
    const classAWall = session.lastUplinkWallMs != null ? Number(session.lastUplinkWallMs) : null;
    const classAStale = classAWall == null || Date.now() - classAWall > maxAge;
    const classCRx1Still =
      Boolean(pullObj._syscomClassCRx1) &&
      classATmst > 0 &&
      classARxStillOpen(
        classAWall == null ? Number.POSITIVE_INFINITY : Date.now() - classAWall,
        resolveClassARxDelaySec(session, gwBandU),
        {
          windowMode: 'RX1',
          rx2AfterRx1Sec: getRx2AfterRx1Sec(),
          slackMs: envInt('SYSCOM_LNS_CLASS_A_TX_SLACK_MS', 300),
        }
      );

    const gwForceImme =
      cls === 'C' &&
      gwEui &&
      typeof store.lnsGwForceClassCImme === 'function' &&
      store.lnsGwForceClassCImme(gwEui);
    if (cls === 'C' && !classCRx1Still && classCUseGatewayTmst() && hasTmst && !tmstStale && !gwForceImme) {
      tx.imme = false;
      tx.tmst = (tmstBase + classCTmstOffsetUs()) >>> 0;
      tx.freq = r2.freq;
      tx.datr = r2.datr;
      if (!omitCodr500) tx.codr = r2.codr;
      if (isUs) tx.rfch = us915DownlinkRfch(tx.freq, tx.rfch, process.env.SYSCOM_LNS_TX_RFCH_IMME_US915);
    } else if ((cls === 'A' && classATmst > 0 && !classAStale) || classCRx1Still) {
      const rxDelaySec = resolveClassARxDelaySec(session, gwBandU);
      const win = classCRx1Still ? 'RX1' : classARxWindowMode();
      tx.imme = false;
      if (win === 'RX2') {
        const afterRx1Sec = getRx2AfterRx1Sec();
        const secOffset = rxDelaySec + afterRx1Sec;
        tx.tmst = (classATmst + secOffset * 1_000_000) >>> 0;
        tx.freq = r2.freq;
        tx.datr = r2.datr;
      } else {
        tx.tmst = (classATmst + classARx1DelayUs(rxDelaySec)) >>> 0;
        if (isUs) {
          tx.freq = getUs915Rx1Freq(Number(rxpkStub.freq));
          tx.datr = getUs915Rx1Datr(rxpkStub.datr);
        } else {
          tx.freq = Number(rxpkStub.freq);
          tx.datr = String(rxpkStub.datr || r2.datr);
        }
      }
      if (!omitCodr500) tx.codr = r2.codr;
      if (isUs) tx.rfch = us915DownlinkRfch(tx.freq, tx.rfch, process.env.SYSCOM_LNS_TX_RFCH_IMME_US915);
    } else if (cls === 'A') {
      /**
       * No pasar a `imme` (el medidor clase A no está escuchando en continuo).
       * Si el tmst ya es viejo el GW marcará TOO_LATE; reencolar al próximo uplink es correcto.
       * La cadena de 923 MHz sí se corrige: un `rfch` de uplink deja el TX sin salir.
       */
      if (isUs) tx.rfch = us915DownlinkRfch(tx.freq, tx.rfch, process.env.SYSCOM_LNS_TX_RFCH_IMME_US915);
    } else {
      tx.imme = true;
      delete tx.tmst;
      tx.freq = r2.freq;
      tx.datr = r2.datr;
      if (!omitCodr500) tx.codr = r2.codr;
      if (isUs) tx.rfch = us915DownlinkRfch(tx.freq, tx.rfch, process.env.SYSCOM_LNS_TX_RFCH_IMME_US915);
    }

    if (String(process.env.SYSCOM_LNS_LOG_DOWNLINK_SCHEDULE || '').trim() === '1') {
      const changed = prevTmst !== tx.tmst || prevImme !== Boolean(tx.imme);
      if (changed) {
        console.log('[LNS] txpk refrescado en PULL_RESP', {
          devEui,
          cls,
          imme: Boolean(tx.imme),
          tmst: tx.tmst != null ? tx.tmst : null,
          lastRxTmst: session.lastRxTmst,
          gwLastRxTmst: tmstBase,
          staleMs: lastWall != null ? Date.now() - Number(lastWall) : null,
        });
      }
    }
    return JSON.stringify(pullObj);
  }

  return {
    processPushJson,
    enqueueAppDownlink,
    processRxpk,
    normalizeDeviceClass,
    handleTxAck,
    refreshPullRespJsonBeforeSend,
    noteGwRxActivity,
  };
}

module.exports = {
  createLorawanLnsEngine,
  getUs915Rx1Datr,
  getUs915Rx1Freq,
  shouldSuppressOtaaJoinForLiveSession,
  resolveFcnt32ForMic,
};
