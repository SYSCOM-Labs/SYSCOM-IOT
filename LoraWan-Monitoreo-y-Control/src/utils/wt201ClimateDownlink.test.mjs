import test from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeWt201ClimateSetpoint,
  evaluateClimateRule,
  normalizeClimateRule,
  normalizeClimateTemps,
  readClimateModeFromTelemetry,
} from './wt201ClimateDownlink.js';

test('consigna frío 23 °C', () => {
  assert.equal(encodeWt201ClimateSetpoint('cool', 23), 'ffb70217');
});

test('consigna calor 23 °C', () => {
  assert.equal(encodeWt201ClimateSetpoint('heat', 23), 'ffb70017');
});

test('temperaturas del widget', () => {
  assert.deepEqual(normalizeClimateTemps('20, 23, 23, 99'), [20, 23]);
  assert.deepEqual(normalizeClimateTemps([]), [20, 21, 22, 23, 24, 25]);
});

test('regla de clima por umbrales', () => {
  const rule = normalizeClimateRule({
    enabled: true,
    coolAtOrAbove: 25,
    heatAtOrBelow: 20,
    targetTemp: 22,
  });
  assert.deepEqual(evaluateClimateRule(rule, 25), { mode: 'cool', targetTemp: 22 });
  assert.deepEqual(evaluateClimateRule(rule, 26.4), { mode: 'cool', targetTemp: 22 });
  assert.deepEqual(evaluateClimateRule(rule, 20), { mode: 'heat', targetTemp: 22 });
  assert.deepEqual(evaluateClimateRule(rule, 18), { mode: 'heat', targetTemp: 22 });
  assert.equal(evaluateClimateRule(rule, 22), null);
  assert.equal(evaluateClimateRule({ ...rule, enabled: false }, 26), null);
});

test('modo desde telemetría WT201', () => {
  assert.equal(readClimateModeFromTelemetry({ temperature_control_mode: 'cool' }), 'cool');
  assert.equal(readClimateModeFromTelemetry({ temperature_control_mode: 'heat' }), 'heat');
  assert.equal(readClimateModeFromTelemetry({ temperature_control_mode: 'auto' }), 'auto');
});
