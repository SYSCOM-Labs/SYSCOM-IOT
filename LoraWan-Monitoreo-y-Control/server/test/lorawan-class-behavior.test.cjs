'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { downlinkDeferUntilUplink, downlinkUsesClassCImme } = require('../lib/lorawan-class-behavior.cjs');

test('clase C: downlink inmediato sin esperar uplink', () => {
  assert.equal(downlinkDeferUntilUplink('C'), false);
  assert.equal(downlinkUsesClassCImme('C'), true);
});

test('clase A: esperar ventana / cola tras uplink', () => {
  assert.equal(downlinkDeferUntilUplink('A'), true);
  assert.equal(downlinkUsesClassCImme('A'), false);
});

test('classARxStillOpen: RX1 de 1 s no admite un click 2 s después del uplink', () => {
  const { classARxStillOpen } = require('../lib/lorawan-class-behavior.cjs');
  assert.equal(classARxStillOpen(50, 1, { slackMs: 300 }), true);
  assert.equal(classARxStillOpen(2000, 1, { slackMs: 300 }), false);
  assert.equal(classARxStillOpen(2000, 5, { slackMs: 300 }), true);
  assert.equal(classARxStillOpen(4800, 5, { slackMs: 300 }), false);
  assert.equal(classARxStillOpen(1500, 1, { windowMode: 'RX2', rx2AfterRx1Sec: 1, slackMs: 300 }), true);
  assert.equal(classARxStillOpen(2500, 1, { windowMode: 'RX2', rx2AfterRx1Sec: 1, slackMs: 300 }), false);
});

test('clase C imme espera a que cierren RX1 y RX2 en US915', () => {
  const { classCImmeQuietMs, nextClassCDownlinkMs } = require('../lib/lorawan-class-behavior.cjs');
  assert.equal(classCImmeQuietMs(2500, 5, 1, 1200), 7200);
  assert.equal(classCImmeQuietMs(10000, 5, 1, 1200), 10000);
  assert.equal(classCImmeQuietMs(0, 1, 1, 1200), 3200);

  const now = 120000;
  const first = nextClassCDownlinkMs(now, now, now + 7200, 0, 4500);
  assert.equal(first, now + 7200);
  const second = nextClassCDownlinkMs(now, now, 0, first, 4500);
  assert.equal(second, first + 4500);
  const afterQuiet = nextClassCDownlinkMs(first + 10000, first + 10000, first + 10000, first, 4500);
  assert.equal(afterQuiet, first + 10000);
});

test('hueco clase C post-uplink + GAP retrasa PULL_RESP más allá de RX1 US915 (5 s)', () => {
  const {
    classCGwFloorMissesClassARx1,
    downlinkPullRespUsesClassCGwFloor,
  } = require('../lib/lorawan-class-behavior.cjs');
  const postUplinkQuietMs = Math.max(1600, Math.floor(4500 * 0.55));
  assert.equal(classCGwFloorMissesClassARx1(postUplinkQuietMs, 4500, 5, 300), true);
  assert.equal(classCGwFloorMissesClassARx1(0, 0, 5, 300), false);
  assert.equal(downlinkPullRespUsesClassCGwFloor('A'), false);
  assert.equal(downlinkPullRespUsesClassCGwFloor('B'), false);
  assert.equal(downlinkPullRespUsesClassCGwFloor('C'), true);
});

test('resolveClassARxDelaySec: US915 no transmite a +1 s si la sesión quedó en default 1', () => {
  const { resolveClassARxDelaySec } = require('../lib/lorawan-class-behavior.cjs');
  assert.equal(resolveClassARxDelaySec(1, true), 5);
  assert.equal(resolveClassARxDelaySec(null, true), 5);
  assert.equal(resolveClassARxDelaySec(5, true), 5);
  assert.equal(resolveClassARxDelaySec(1, false), 1);
  assert.equal(resolveClassARxDelaySec(null, false), 1);
});

test('shouldSuppressOtaaJoinForLiveSession: no rotar claves si hay fcntUp reciente', () => {
  const { shouldSuppressOtaaJoinForLiveSession } = require('../lib/lorawan-class-behavior.cjs');
  const now = 1_789_745_324_126;
  const win = 45_000;
  assert.equal(
    shouldSuppressOtaaJoinForLiveSession(
      { fcntUp: 2, lastUplinkWallMs: now - 10_000 },
      now,
      win
    ),
    true
  );
  assert.equal(
    shouldSuppressOtaaJoinForLiveSession({ fcntUp: -1, lastUplinkWallMs: now - 1000 }, now, win),
    false
  );
  assert.equal(
    shouldSuppressOtaaJoinForLiveSession(
      { fcntUp: 2, lastUplinkWallMs: now - 60_000 },
      now,
      win
    ),
    false
  );
  assert.equal(shouldSuppressOtaaJoinForLiveSession({ fcntUp: 2, lastUplinkWallMs: now }, now, 0), false);
  assert.equal(
    shouldSuppressOtaaJoinForLiveSession(
      { fcntUp: 2, lastUplinkWallMs: now - 5_000, pendingMacAck: true },
      now,
      win
    ),
    false
  );
});

test('classAUplinkFlushPriority: el HEX de RX1 gana al ACK MAC / clase C', () => {
  const {
    CLASS_A_UPLINK_FLUSH_PRIORITY,
    classAUplinkFlushPriority,
  } = require('../lib/lorawan-class-behavior.cjs');
  assert.equal(CLASS_A_UPLINK_FLUSH_PRIORITY, 254);
  assert.equal(classAUplinkFlushPriority(undefined), 254);
  assert.equal(classAUplinkFlushPriority(0), 254);
  assert.equal(classAUplinkFlushPriority(128), 254);
  assert.equal(classAUplinkFlushPriority(255), 255);
});

test('isRetransmittedUplinkFcnt: reintento y primer paquete tras join', () => {
  const { isRetransmittedUplinkFcnt } = require('../lib/lorawan-class-behavior.cjs');
  assert.equal(isRetransmittedUplinkFcnt(-1, 0), false);
  assert.equal(isRetransmittedUplinkFcnt(0, 0), true);
  assert.equal(isRetransmittedUplinkFcnt(12, 12), true);
  assert.equal(isRetransmittedUplinkFcnt(12, 13), false);
});

test('shouldSendMacAckOnlyAfterUplink: confirma aunque el cierre de válvula ya no se reenvíe', () => {
  const { shouldSendMacAckOnlyAfterUplink } = require('../lib/lorawan-class-behavior.cjs');
  assert.equal(
    shouldSendMacAckOnlyAfterUplink({
      flushed: null,
      deferredStillQueued: true,
      pendingMacAck: true,
      suppressQueuedFlush: true,
    }),
    true
  );
});

test('shouldSendMacAckOnlyAfterUplink: no tapa un HEX de válvula encolado', () => {
  const { shouldSendMacAckOnlyAfterUplink } = require('../lib/lorawan-class-behavior.cjs');
  assert.equal(
    shouldSendMacAckOnlyAfterUplink({ flushed: true, deferredStillQueued: false, pendingMacAck: true }),
    false
  );
  assert.equal(
    shouldSendMacAckOnlyAfterUplink({ flushed: null, deferredStillQueued: true, pendingMacAck: true }),
    false
  );
  assert.equal(
    shouldSendMacAckOnlyAfterUplink({ flushed: null, deferredStillQueued: false, pendingMacAck: true }),
    true
  );
  assert.equal(
    shouldSendMacAckOnlyAfterUplink({ flushed: null, deferredStillQueued: false, pendingMacAck: false }),
    false
  );
  assert.equal(
    shouldSendMacAckOnlyAfterUplink({
      flushed: null,
      deferredStillQueued: false,
      pendingMacAck: true,
      macAnsSent: true,
    }),
    false
  );
});

test('parseClassAAppRestoreFromPullJson: solo clase A con payload de app', () => {
  const { parseClassAAppRestoreFromPullJson } = require('../lib/lorawan-class-behavior.cjs');
  const hex = 'fefefefe6818360026200268140e35dd93373533333363636363eeee9a16';
  const ok = {
    txpk: { imme: false, tmst: 1 },
    _syscomAppRestore: {
      fPort: 2,
      payloadHex: hex,
      deviceClass: 'A',
      confirmed: false,
      devEui: '004a7701240c107c',
    },
  };
  const parsed = parseClassAAppRestoreFromPullJson(JSON.stringify(ok));
  assert.ok(parsed);
  assert.equal(parsed.fPort, 2);
  assert.equal(parsed.payloadHex, hex);
  assert.equal(parsed.devEui, '004a7701240c107c');
  assert.equal(
    parseClassAAppRestoreFromPullJson({
      _syscomLnsKind: 'join_accept',
      _syscomAppRestore: ok._syscomAppRestore,
    }),
    null
  );
  assert.equal(
    parseClassAAppRestoreFromPullJson({
      txpk: { imme: true },
      _syscomAppRestore: { ...ok._syscomAppRestore, deviceClass: 'A' },
    }),
    null
  );
  assert.equal(
    parseClassAAppRestoreFromPullJson({
      txpk: { imme: false },
      _syscomAppRestore: { ...ok._syscomAppRestore, deviceClass: 'C' },
    }),
    null
  );
});

test('ACK-only FPort 0: MIC válido con NwkSKey', () => {
  const lora_packet = require('lora-packet');
  const nwk = Buffer.alloc(16, 1);
  const app = Buffer.alloc(16, 2);
  const pkt = lora_packet.fromFields(
    {
      MType: 'Unconfirmed Data Down',
      DevAddr: Buffer.from('2412B410', 'hex'),
      FCtrl: { ADR: false, ACK: true, FPending: false },
      FCnt: 0,
      FPort: 0,
      payload: Buffer.alloc(0),
    },
    app,
    nwk,
    null
  );
  assert.equal(pkt.getFPort(), 0);
  assert.equal(pkt.getFCtrlACK(), true);
  const mic = pkt.MIC;
  assert.ok(Buffer.isBuffer(mic) && mic.length === 4);
  assert.notEqual(mic.toString('hex').toLowerCase(), 'eeeeeeee');
  assert.equal(lora_packet.verifyMIC(pkt, nwk, undefined, Buffer.from('0000', 'hex')), true);
});

test('DeviceTimeReq FPort 0 0x0D exige DeviceTimeAns, no un ACK vacío', () => {
  const { uplinkHasDeviceTimeReq, buildDeviceTimeAnsMac, DEVICE_TIME_CID } = require('../lib/lorawan-class-behavior.cjs');
  assert.equal(uplinkHasDeviceTimeReq(0, Buffer.from([0x0d]), Buffer.alloc(0)), true);
  assert.equal(uplinkHasDeviceTimeReq(2, Buffer.from([0xfe, 0xfe]), Buffer.alloc(0)), false);
  assert.equal(uplinkHasDeviceTimeReq(2, Buffer.alloc(0), Buffer.from([0x0d])), true);
  const ans = buildDeviceTimeAnsMac(1_789_766_928_675);
  assert.equal(ans.length, 6);
  assert.equal(ans[0], DEVICE_TIME_CID);
  const lora_packet = require('lora-packet');
  const nwk = Buffer.alloc(16, 1);
  const app = Buffer.alloc(16, 2);
  const pkt = lora_packet.fromFields(
    {
      MType: 'Unconfirmed Data Down',
      DevAddr: Buffer.from('F915C7E7', 'hex'),
      FCtrl: { ADR: false, ACK: true, FPending: false },
      FCnt: 4,
      FPort: 2,
      payload: Buffer.from('fefefefe6818360026200268140e35dd93373533333363636363eeee9a16', 'hex'),
      FOpts: ans,
    },
    app,
    nwk,
    null
  );
  assert.equal(pkt.getFPort(), 2);
  assert.ok(Buffer.isBuffer(pkt.FOpts) && pkt.FOpts.equals(ans));
  assert.equal(lora_packet.verifyMIC(pkt, nwk, undefined, Buffer.from('0000', 'hex')), true);
});

test('US915: la bajada de 923 MHz no hereda el rfch del uplink', () => {
  const { us915DownlinkRfch } = require('../lib/lorawan-class-behavior.cjs');
  assert.equal(us915DownlinkRfch(923.9, 1, undefined), 0);
  assert.equal(us915DownlinkRfch(904.6, 1, undefined), 1);
  assert.equal(us915DownlinkRfch(923.3, 1, '0'), 0);
});

test('LinkCheckAns y reenvío del mismo Join-Accept', () => {
  const {
    buildLinkCheckAnsMac,
    shouldResendSameJoinAccept,
    uplinkHasDeviceTimeReq,
  } = require('../lib/lorawan-class-behavior.cjs');
  const ans = buildLinkCheckAnsMac(10, 1);
  assert.deepEqual([...ans], [0x02, 10, 1]);
  assert.equal(buildLinkCheckAnsMac(300, -2)[1], 254);
  assert.equal(buildLinkCheckAnsMac(300, -2)[2], 0);
  const fresh = { fcntUp: -1, lastUplinkWallMs: 1_000 };
  assert.equal(shouldResendSameJoinAccept(fresh, 1_000 + 15_000, 120_000), true);
  assert.equal(shouldResendSameJoinAccept({ fcntUp: 4, lastUplinkWallMs: 1_000 }, 1_500, 120_000), false);
  assert.equal(shouldResendSameJoinAccept(fresh, 1_000 + 120_000, 120_000), false);
  assert.equal(uplinkHasDeviceTimeReq(0, Buffer.from([0x02, 0x0d]), Buffer.alloc(0)), true);
});

test('FCnt de retransmisión no salta 65536', () => {
  const { resolveFcnt32ForMic } = require('../lorawan-lns-engine');
  assert.equal(resolveFcnt32ForMic(10, 10).fcnt32, 10);
  assert.equal(resolveFcnt32ForMic(10, 11).fcnt32, 11);
  assert.equal(resolveFcnt32ForMic(65535, 0).fcnt32, 65536);
});
