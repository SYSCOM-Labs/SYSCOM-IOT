/**
 * Consigna de clima WT201 (Milesight).
 * Debe coincidir con `server/lib/wt201-downlink-encode.cjs`:
 * `ffb7` + modo + temperatura. Modo 0 = calor, modo 2 = frío.
 */

export const DEFAULT_CLIMATE_TEMPS = [20, 21, 22, 23, 24, 25];

/** Regla de ejemplo: a 25 °C o más enfría hasta 23 °C; a 20 °C o menos calienta hasta 21 °C. */
export const DEFAULT_CLIMATE_RULE = {
  enabled: false,
  coolAtOrAbove: 25,
  heatAtOrBelow: 20,
  coolTargetTemp: 23,
  heatTargetTemp: 21,
  targetTemp: 22,
};

const MODE_BYTE = { heat: 0, cool: 2 };

/**
 * @param {'heat' | 'cool'} mode
 * @param {number} tempC
 * @returns {string | null}
 */
export function encodeWt201ClimateSetpoint(mode, tempC) {
  const modeByte = MODE_BYTE[mode];
  const t = Math.round(Number(tempC));
  if (modeByte == null) return null;
  if (!Number.isFinite(t) || t < 0 || t > 127) return null;
  return `ffb7${modeByte.toString(16).padStart(2, '0')}${(t & 0x7f).toString(16).padStart(2, '0')}`;
}

/** Encender el control de temperatura del WT201. */
export const WT201_CLIMATE_ENABLE_HEX = 'ffc501';

/**
 * @param {unknown} raw
 * @returns {number[]}
 */
export function normalizeClimateTemps(raw) {
  const src = Array.isArray(raw)
    ? raw
    : String(raw ?? '')
        .split(/[,\s]+/)
        .filter(Boolean);
  const out = [];
  for (const item of src) {
    const n = Math.round(Number(item));
    if (!Number.isFinite(n) || n < 10 || n > 35) continue;
    if (!out.includes(n)) out.push(n);
  }
  out.sort((a, b) => a - b);
  return out.length ? out.slice(0, 12) : [...DEFAULT_CLIMATE_TEMPS];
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

/**
 * @param {Record<string, unknown> | null | undefined} props
 * @returns {'heat' | 'cool' | 'auto' | null}
 */
export function readClimateModeFromTelemetry(props) {
  const raw = telemetryScalar(props, 'temperature_control_mode');
  if (raw == null) return null;
  const s = String(raw).trim().toLowerCase();
  if (s === 'cool' || s === '2' || s === 'frio' || s === 'frío') return 'cool';
  if (s === 'heat' || s === 'em_heat' || s === '0' || s === '1' || s === 'caliente' || s === 'calor') return 'heat';
  if (s === 'auto' || s === '3') return 'auto';
  return null;
}

/**
 * @param {Record<string, unknown> | null | undefined} props
 * @returns {number | null}
 */
export function readClimateNumber(props, key) {
  const raw = telemetryScalar(props, key);
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function clampClimateRuleTemp(raw, fallback) {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(35, Math.max(5, n));
}

/**
 * @param {unknown} raw
 * @returns {{ enabled: boolean, coolAtOrAbove: number, heatAtOrBelow: number, coolTargetTemp: number, heatTargetTemp: number }}
 */
export function normalizeClimateRule(raw) {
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
 * Decide el modo cuando la temperatura ambiente cruza los umbrales.
 * Cada modo lleva su propia consigna para que el equipo se detenga ahí.
 * Entre ambos umbrales no cambia nada.
 * @param {unknown} rawRule
 * @param {unknown} roomTemp
 * @returns {{ mode: 'heat' | 'cool', targetTemp: number } | null}
 */
export function evaluateClimateRule(rawRule, roomTemp) {
  const rule = normalizeClimateRule(rawRule);
  if (!rule.enabled) return null;
  if (!(rule.coolAtOrAbove > rule.heatAtOrBelow)) return null;
  const temp = Number(roomTemp);
  if (!Number.isFinite(temp)) return null;
  if (temp >= rule.coolAtOrAbove) return { mode: 'cool', targetTemp: rule.coolTargetTemp };
  if (temp <= rule.heatAtOrBelow) return { mode: 'heat', targetTemp: rule.heatTargetTemp };
  return null;
}

/**
 * @param {Record<string, unknown> | null | undefined} props
 * @returns {boolean}
 */
export function climateControlIsDisabled(props) {
  const raw = telemetryScalar(props, 'temperature_control_enable');
  if (raw == null) return false;
  const s = String(raw).trim().toLowerCase();
  return s === 'disable' || s === 'disabled' || s === '0' || s === 'off' || s === 'false';
}
