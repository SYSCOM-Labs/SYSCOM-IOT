'use strict';

/**
 * Aplica la regla del widget Control de clima cuando llega telemetría.
 * No depende del navegador: la configuración vive en las preferencias BSD del servidor.
 */

const {
  evaluateClimateRule,
  readClimateNumber,
  readClimateMode,
  climateControlIsDisabled,
  climateSetpointHex,
  encodeTemperatureControlEnable,
  isClimateWidgetKey,
  deviceIdFromClimateWidgetKey,
} = require('./lib/wt201-climate-rule.cjs');

/** @type {null | { store: object, tryLnsAppDownlinkEnqueue: Function, appendDownlinkLog: Function, insertUiEventWithStream: Function }} */
let _ctx = null;

/** `userId::deviceId::widgetKey` → { hex, at } */
const lastSent = {};

const RESEND_MS = 120000;

function configure(ctx) {
  _ctx = ctx;
}

function parsePrefs(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function collectClimateRules(store, userId, deviceId) {
  const found = [];
  const seen = new Set();

  const pushFromMap = (valueWidgets, onlyDeviceKey) => {
    if (!valueWidgets || typeof valueWidgets !== 'object') return;
    for (const [key, cfg] of Object.entries(valueWidgets)) {
      if (!isClimateWidgetKey(key) || !cfg || typeof cfg !== 'object') continue;
      if (onlyDeviceKey) {
        const keyDevice = deviceIdFromClimateWidgetKey(key);
        if (keyDevice && keyDevice !== String(deviceId)) continue;
      } else {
        const bound = cfg.data?.panelBoundDeviceId != null ? String(cfg.data.panelBoundDeviceId).trim() : '';
        if (bound !== String(deviceId)) continue;
      }
      const sig = `${key}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      found.push({ key, rule: cfg.data?.climateRule });
    }
  };

  try {
    const row =
      typeof store.getDeviceBsdPreferencesWithPeerFallback === 'function'
        ? store.getDeviceBsdPreferencesWithPeerFallback(userId, deviceId)
        : store.getDeviceBsdPreferences(userId, deviceId);
    pushFromMap(row?.prefs?.valueWidgets, true);
  } catch {
    /* ignore */
  }

  try {
    const rows = store.db
      .prepare('SELECT prefs_json FROM user_panel_bsd_preferences WHERE user_id = ?')
      .all(String(userId));
    for (const row of rows || []) {
      const prefs = parsePrefs(row.prefs_json);
      pushFromMap(prefs.valueWidgets, false);
    }
  } catch {
    /* ignore */
  }

  return found;
}

function alreadyAtTarget(props, mode, targetTemp) {
  const reportedMode = readClimateMode(props);
  const reportedTarget = readClimateNumber(props, 'target_temperature');
  if (reportedMode !== mode) return false;
  if (reportedTarget == null) return false;
  return Math.round(reportedTarget) === Math.round(targetTemp);
}

function enqueueClimateHex(userId, deviceId, ud, hex, ruleName) {
  const r = _ctx.tryLnsAppDownlinkEnqueue(
    userId,
    deviceId,
    ud,
    { payloadHex: hex, confirmed: false },
    { skipTxAckTrack: true, priority: 200, delayMs: 200, deferUntilUplink: true }
  );
  if (!r || !r.ok || r.duplicateSkipped) return r;
  _ctx.appendDownlinkLog(userId, {
    deviceId,
    devEUI: r.deui,
    fPort: r.fPort,
    payloadHex: r.hex,
    lns: true,
    source: 'automation',
    ruleName,
    deferred: Boolean(r.deferred),
    pendingId: r.pendingId,
    ...(r.out || {}),
  });
  if (_ctx.insertUiEventWithStream && r.deui) {
    _ctx.insertUiEventWithStream(
      userId,
      r.deui,
      r.deferred ? 'downlink_deferred' : 'downlink_sent',
      JSON.stringify({
        deviceId,
        devEUI: r.deui,
        payloadHex: r.hex,
        source: 'automation',
        ruleName,
        deferred: Boolean(r.deferred),
      })
    );
  }
  return r;
}

function applyRule(userId, deviceId, props, widgetKey, rawRule) {
  const roomTemp = readClimateNumber(props, 'temperature');
  const decision = evaluateClimateRule(rawRule, roomTemp);
  if (!decision) return;
  if (alreadyAtTarget(props, decision.mode, decision.targetTemp)) return;

  const hex = climateSetpointHex(decision.mode, decision.targetTemp);
  if (!hex) return;

  const stateKey = `${userId}::${deviceId}::${widgetKey}`;
  const prev = lastSent[stateKey];
  if (prev && prev.hex === hex && Date.now() - prev.at < RESEND_MS) return;

  const ud = _ctx.store.getUserDevice(userId, deviceId);
  if (!ud) return;

  const ruleName = 'Regla de clima';
  if (climateControlIsDisabled(props)) {
    enqueueClimateHex(userId, deviceId, ud, encodeTemperatureControlEnable(1), ruleName);
  }
  const sent = enqueueClimateHex(userId, deviceId, ud, hex, ruleName);
  if (sent && sent.ok) {
    lastSent[stateKey] = { hex, at: Date.now() };
    console.info(
      '[climate-rule] %s · %s °C → %s %s °C · %s',
      deviceId,
      roomTemp,
      decision.mode,
      decision.targetTemp,
      hex
    );
  }
}

function onTelemetry(payload) {
  if (!_ctx || !payload) return;
  const { userIds, deviceId, properties } = payload;
  if (!Array.isArray(userIds) || !deviceId) return;
  const props = properties && typeof properties === 'object' ? properties : {};
  if (readClimateNumber(props, 'temperature') == null) return;

  for (const uid of userIds) {
    const userId = String(uid);
    try {
      const rules = collectClimateRules(_ctx.store, userId, String(deviceId));
      for (const item of rules) {
        applyRule(userId, String(deviceId), props, item.key, item.rule);
      }
    } catch (e) {
      console.warn('[climate-rule] user', userId, e && e.message);
    }
  }
}

module.exports = {
  configure,
  onTelemetry,
  __test: {
    collectClimateRules,
    alreadyAtTarget,
  },
};
