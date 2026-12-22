'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  evaluateClimateRule,
  climateSetpointHex,
  isClimateWidgetKey,
} = require('../lib/wt201-climate-rule.cjs');

test('regla WT201: 25 °C pasa a frío y 20 °C pasa a calor', () => {
  const rule = {
    enabled: true,
    coolAtOrAbove: 25,
    heatAtOrBelow: 20,
    coolTargetTemp: 23,
    heatTargetTemp: 21,
  };
  assert.deepEqual(evaluateClimateRule(rule, 25), { mode: 'cool', targetTemp: 23 });
  assert.deepEqual(evaluateClimateRule(rule, 20), { mode: 'heat', targetTemp: 21 });
  assert.equal(evaluateClimateRule(rule, 23), null);
  assert.equal(climateSetpointHex('cool', 23), 'ffb70217');
  assert.equal(climateSetpointHex('heat', 21), 'ffb70015');
});

test('regla WT201 antigua conserva la consigna única en ambos modos', () => {
  const rule = { enabled: true, coolAtOrAbove: 24, heatAtOrBelow: 20, targetTemp: 23 };
  assert.deepEqual(evaluateClimateRule(rule, 24), { mode: 'cool', targetTemp: 23 });
  assert.deepEqual(evaluateClimateRule(rule, 20), { mode: 'heat', targetTemp: 23 });
});

test('clave del widget de clima', () => {
  assert.equal(isClimateWidgetKey('device|wt201|dw_climate'), true);
  assert.equal(isClimateWidgetKey('panel|dashboard_main|dw_climate__a1'), true);
  assert.equal(isClimateWidgetKey('device|wt201|dw_switch'), false);
});
