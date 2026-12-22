'use strict';

/**
 * Regla de clima del widget WT201.
 * Misma decisión que `src/utils/wt201ClimateDownlink.js`.
 */

const { encodeTemperatureControl, encodeTemperatureControlEnable } = require('./wt201-downlink-encode.cjs');

const DEFAULT_CLIMATE_RULE = {
  enabled: false,
  coolAtOrAbove: 25,
  heatAtOrBelow: 20,
  coolTargetTemp: 23,
  heatTargetTemp: 21,
  targetTemp: 22,
};

function clampClimateRuleTemp(raw, fallback) {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(35, Math.max(5, n));
}

function normalizeClimateRule(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const legacyTarget = src.targetTemp == null || src.targetTemp === ''
    ? null
    : clampClimateRuleTemp(src.targetTemp, DEFAULT_CLIMATE_RULE.targetTemp);
  return {
    enabled: src.enabled === true || src.enabled === 1 || src.enabled === '1' || src.enabled === 'true',
    coolAtOrAbove: clampClimateRuleTemp(src.coolAtOrAbove, DEFAULT_CLIMATE_RULE.coolAtOrAbove),
    heatAtOrBelow: clampClimateRuleTemp(src.heatAtOrBelow, DEFAULT_CLIMATE_RULE.heatAtOrBelow),
    coolTargetTemp: clampClimateRuleTemp(
      src.coolTargetTemp,
      legacyTarget ?? DEFAULT_CLIMATE_RULE.coolTargetTemp
    ),
    heatTargetTemp: clampClimateRuleTemp(
      src.heatTargetTemp,
      legacyTarget ?? DEFAULT_CLIMATE_RULE.heatTargetTemp
    ),
  };
}

/**
 * @returns {{ mode: 'heat' | 'cool', targetTemp: number } | null}
 */
function evaluateClimateRule(rawRule, roomTemp) {
  const rule = normalizeClimateRule(rawRule);
  if (!rule.enabled) return null;
  if (!(rule.coolAtOrAbove > rule.heatAtOrBelow)) return null;
  const temp = Number(roomTemp);
  if (!Number.isFinite(temp)) return null;
  if (temp >= rule.coolAtOrAbove) return { mode: 'cool', targetTemp: rule.coolTargetTemp };
  if (temp <= rule.heatAtOrBelow) return { mode: 'heat', targetTemp: rule.heatTargetTemp };
  return null;
}

function telemetryScalar(props, key) {
  if (!props || typeof props !== 'object') return null;
  const direct = props[key];
  if (direct != null && typeof direct !== 'object') return direct;
  if (direct && typeof direct === 'object' && direct.value != null) return direct.value;
  const nested = props.properties?.[key];
  if (nested != null && typeof nested !== 'object') return nested;
  if (nested && typeof nested === 'object' && nested.value != null) return nested.value;
  return null;
}

function readClimateNumber(props, key) {
  const raw = telemetryScalar(props, key);
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function readClimateMode(props) {
  const raw = telemetryScalar(props, 'temperature_control_mode');
  if (raw == null) return null;
  const s = String(raw).trim().toLowerCase();
  if (s === 'cool' || s === '2' || s === 'frio' || s === 'frío') return 'cool';
  if (s === 'heat' || s === 'em_heat' || s === '0' || s === '1' || s === 'caliente' || s === 'calor') return 'heat';
  if (s === 'auto' || s === '3') return 'auto';
  return null;
}

function climateControlIsDisabled(props) {
  const raw = telemetryScalar(props, 'temperature_control_enable');
  if (raw == null) return false;
  const s = String(raw).trim().toLowerCase();
  return s === 'disable' || s === 'disabled' || s === '0' || s === 'off' || s === 'false';
}

function climateSetpointHex(mode, targetTemp) {
  const modeByte = mode === 'heat' ? 0 : mode === 'cool' ? 2 : null;
  if (modeByte == null) return null;
  return encodeTemperatureControl(modeByte, targetTemp, 0);
}

function isClimateWidgetKey(storageKey) {
  const slot = String(storageKey || '').split('|').pop() || '';
  return slot === 'dw_climate' || slot.startsWith('dw_climate__');
}

function deviceIdFromClimateWidgetKey(storageKey) {
  const parts = String(storageKey || '').split('|');
  if (parts[0] === 'device' && parts[1]) return String(parts[1]).trim();
  return '';
}

module.exports = {
  DEFAULT_CLIMATE_RULE,
  normalizeClimateRule,
  evaluateClimateRule,
  readClimateNumber,
  readClimateMode,
  climateControlIsDisabled,
  climateSetpointHex,
  encodeTemperatureControlEnable,
  isClimateWidgetKey,
  deviceIdFromClimateWidgetKey,
};
