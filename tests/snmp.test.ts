import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import snmp from 'net-snmp';
import { SnmpConfigError, parseSnmpConfig, type SnmpTargetConfig } from '../server/snmp/snmpConfig.js';
import {
  OID,
  counterDelta,
  counterValue,
  createNetSnmpClient,
  elapsedSeconds,
  pollTarget,
  sensorValue,
  type CounterSnapshot,
  type SnmpClient,
  type Varbind,
} from '../server/snmp/snmpPoller.js';
import { TRAP, applyClear, trapOid, trapToAlarm } from '../server/snmp/snmpTraps.js';
import { SnmpCollector } from '../server/snmp/snmpCollector.js';
import type { AlarmEvent } from '../shared/types.js';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

test('the example SNMP configuration is valid', () => {
  const cfg = parseSnmpConfig(JSON.parse(fs.readFileSync('config/snmp.example.json', 'utf8')));
  assert.equal(cfg.targets.length, 2);
  assert.equal(cfg.targets[0].version, '2c');
  assert.equal(cfg.targets[1].user?.level, 'authPriv');
  assert.deepEqual(cfg.targets[1].interfaces, [1]);
  assert.equal(cfg.traps.port, 1162);
});

test('SNMP configuration errors are explicit', () => {
  const bad = (raw: unknown, re: RegExp) => assert.throws(() => parseSnmpConfig(raw), (e: Error) => e instanceof SnmpConfigError && re.test(e.message));
  bad({ targets: [{ host: '192.0.2.1' }], traps: { enabled: false } }, /community est obligatoire/);
  bad({ targets: [{ host: '192.0.2.1', community: 'x', metrics: { rx_power_dbm: { oid: 'abc' } } }], traps: { enabled: false } }, /n’est pas un OID numérique/);
  bad({ targets: [{ host: '192.0.2.1', community: 'x', metrics: { rssi: '1.3.6.1.4.1.1.1' } }], traps: { enabled: false } }, /mesure inconnue/);
  bad({ targets: [] }, /sans communauté ni utilisateur/);
  bad({ targets: [{ host: '192.0.2.1', version: '3', user: { name: 'u', auth_key: 'court' } }], traps: { enabled: false } }, /au moins 8 caractères/);
  bad({ targets: [{ host: '192.0.2.1', community: 'a' }, { host: '192.0.2.1', community: 'b' }], traps: { enabled: false } }, /en double/);
});

// ---------------------------------------------------------------------------
// Counters and sensors
// ---------------------------------------------------------------------------

test('counter deltas handle 32-bit wrap, 64-bit Buffers and reboots', () => {
  assert.equal(counterDelta(4_294_967_000n, 200n, 32), 496n);
  assert.equal(counterDelta(500n, 100n, 64), null);
  assert.equal(counterValue({ oid: 'x', type: 70, value: Buffer.from([0x01, 0x00, 0x00, 0x00, 0x00]) }), 4_294_967_296n);
  assert.equal(counterValue({ oid: 'x', type: 128, value: null }), null);

  const snap = (at: number, uptime: number | null): CounterSnapshot => ({ at, uptime_cs: uptime, ifs: new Map() });
  assert.equal(elapsedSeconds(snap(0, 1000), snap(60_000, 7000)), 60);
  assert.equal(elapsedSeconds(snap(0, 900_000), snap(60_000, 300)), null, 'uptime went back: rebooted');
  assert.equal(elapsedSeconds(snap(0, 1000), snap(60_000, 1000)), 60, 'frozen uptime: wall clock');
});

test('ENTITY-SENSOR values follow RFC 3433 scale and precision', () => {
  assert.equal(sensorValue(425, 9, 1), 42.5); // units, 1 decimal
  assert.equal(sensorValue(42_000, 8, 0), 42); // milli
});

// ---------------------------------------------------------------------------
// Polling with a fake device
// ---------------------------------------------------------------------------

function fakeDevice() {
  const state = { inOctets: 1_000_000n, outOctets: 500_000n, uptime: 100_000, rsl: -452 };
  const table = (): Record<string, Varbind[]> => ({
    [OID.ifType]: [
      { oid: `${OID.ifType}.1`, type: 2, value: 24 }, // loopback
      { oid: `${OID.ifType}.2`, type: 2, value: 6 },
    ],
    [OID.ifOperStatus]: [
      { oid: `${OID.ifOperStatus}.1`, type: 2, value: 1 },
      { oid: `${OID.ifOperStatus}.2`, type: 2, value: 1 },
    ],
    [OID.ifName]: [
      { oid: `${OID.ifName}.1`, type: 4, value: Buffer.from('lo') },
      { oid: `${OID.ifName}.2`, type: 4, value: Buffer.from('radio0') },
    ],
    [OID.ifHCInOctets]: [
      { oid: `${OID.ifHCInOctets}.1`, type: 70, value: Buffer.from([0x7f]) },
      { oid: `${OID.ifHCInOctets}.2`, type: 70, value: Buffer.from(state.inOctets.toString(16).padStart(16, '0'), 'hex') },
    ],
    [OID.ifHCOutOctets]: [
      { oid: `${OID.ifHCOutOctets}.1`, type: 70, value: Buffer.from([0x7f]) },
      { oid: `${OID.ifHCOutOctets}.2`, type: 70, value: Buffer.from(state.outOctets.toString(16).padStart(16, '0'), 'hex') },
    ],
    [OID.ifHighSpeed]: [{ oid: `${OID.ifHighSpeed}.2`, type: 66, value: 400 }],
    [OID.entPhySensorType]: [{ oid: `${OID.entPhySensorType}.7`, type: 2, value: 8 }],
    [OID.entPhySensorScale]: [{ oid: `${OID.entPhySensorScale}.7`, type: 2, value: 9 }],
    [OID.entPhySensorPrecision]: [{ oid: `${OID.entPhySensorPrecision}.7`, type: 2, value: 1 }],
    [OID.entPhySensorValue]: [{ oid: `${OID.entPhySensorValue}.7`, type: 2, value: 487 }],
    [OID.entPhySensorOperStatus]: [{ oid: `${OID.entPhySensorOperStatus}.7`, type: 2, value: 1 }],
  });
  const client: SnmpClient = {
    async get(oids) {
      return oids.map((oid) => {
        if (oid === OID.sysDescr) return { oid, type: 4, value: Buffer.from('Huawei OptiX RTN 950A') };
        if (oid === OID.sysObjectID) return { oid, type: 6, value: '1.3.6.1.4.1.2011.2.25' };
        if (oid === OID.sysUpTime) return { oid, type: 67, value: state.uptime };
        if (oid === OID.sysName) return { oid, type: 4, value: Buffer.from('RTN-ALGER-01') };
        if (oid === '1.3.6.1.4.1.99999.1.1') return { oid, type: 2, value: state.rsl };
        return { oid, type: 128, value: null };
      });
    },
    async walk(base) {
      return table()[base] ?? [];
    },
    close() {},
  };
  return { state, client };
}

const TARGET: SnmpTargetConfig = {
  host: '192.0.2.10',
  port: 161,
  version: '2c',
  community: 'public',
  metrics: [{ field: 'rx_power_dbm', oid: '1.3.6.1.4.1.99999.1.1', scale: 0.1, offset: 0 }],
};

test('SNMP polling computes traffic from counters, reads sensors and vendor OIDs', async () => {
  const dev = fakeDevice();
  const first = await pollTarget(dev.client, TARGET, null, 0);
  assert.equal(first.node_id, 'RTN-ALGER-01', 'sysName names the equipment');
  assert.equal(first.entry, null, 'no rate after a single poll');
  assert.equal(first.values.temperature_c, 48.7);
  assert.equal(first.values.rx_power_dbm, -45.2);

  // 60 s later: +75 MB in, +15 MB out -> 10 Mbit/s and 2 Mbit/s
  dev.state.inOctets += 75_000_000n;
  dev.state.outOctets += 15_000_000n;
  dev.state.uptime += 6000;
  const second = await pollTarget(dev.client, TARGET, first.snapshot, 60_000);
  assert.deepEqual(second.interfaces.map((i) => i.name), ['radio0'], 'the loopback is never counted');
  assert.equal(second.values.rx_rate_mbps, 10);
  assert.equal(second.values.tx_rate_mbps, 2);
  assert.equal(second.values.capacity_mbps, 400);
  assert.ok(second.entry);
  assert.equal(second.entry!.throughput_mbps, 10);
  assert.equal(second.entry!.rx_power_dbm, -45.2);
  assert.equal(second.entry!.tech_type, 'microwave_18ghz', 'RTN in sysDescr gives the technology');
  assert.ok(second.entry!.missing_fields?.includes('snr_db'), 'unread fields stay marked as missing');
  assert.equal(second.observation.sys_object_id, '1.3.6.1.4.1.2011.2.25');
});

// ---------------------------------------------------------------------------
// Traps
// ---------------------------------------------------------------------------

test('traps become alarms; linkUp clears the matching linkDown', () => {
  const resolve = (a: string | null) => (a === '192.0.2.10' ? 'RTN-ALGER-01' : a ?? 'inconnu');
  const v2 = (oid: string, extra: Varbind[] = []) => ({
    pdu: { type: 167, varbinds: [{ oid: '1.3.6.1.2.1.1.3.0', type: 67, value: 5 }, { oid: '1.3.6.1.6.3.1.1.4.1.0', type: 6, value: oid }, ...extra] },
    rinfo: { address: '192.0.2.10' },
  });
  const ifVb = [
    { oid: '1.3.6.1.2.1.2.2.1.1.3', type: 2, value: 3 },
    { oid: '1.3.6.1.2.1.31.1.1.1.1.3', type: 4, value: Buffer.from('radio0') },
  ];

  const down = trapToAlarm(v2(TRAP.linkDown, ifVb), resolve, 1)!;
  assert.equal(down.alarm.node_id, 'RTN-ALGER-01');
  assert.equal(down.alarm.code, 'LINK_DOWN:3');
  assert.equal(down.alarm.severity, 'major');
  assert.equal(down.alarm.service_affecting, true);
  assert.match(down.alarm.description, /radio0/);

  const alarms: AlarmEvent[] = [down.alarm];
  const up = trapToAlarm(v2(TRAP.linkUp, ifVb), resolve, 2)!;
  assert.equal(applyClear(alarms, up.clears!, up.alarm.raised_at), 1);
  assert.equal(alarms[0].active, false);

  // SNMPv1 generic trap 2 (linkDown) -> 1.3.6.1.6.3.1.1.5.3 (RFC 3584)
  assert.equal(trapOid({ type: 164, generic: 2, specific: 0, enterprise: '1.3.6.1.4.1.2011' }), TRAP.linkDown);
  assert.equal(trapOid({ type: 164, generic: 6, specific: 17, enterprise: '1.3.6.1.4.1.2011.2' }), '1.3.6.1.4.1.2011.2.0.17');

  const vendor = trapToAlarm(v2('1.3.6.1.4.1.2011.2.15.2.4.3.3.0.1', [{ oid: '1.3.6.1.4.1.2011.1', type: 4, value: Buffer.from('MW_RDI on radio0') }]), resolve, 3)!;
  assert.equal(vendor.alarm.severity, 'warning');
  assert.match(vendor.alarm.description, /Trap Huawei .* sévérité non déterminée — MW_RDI on radio0/);
});

// ---------------------------------------------------------------------------
// Real SNMP over UDP on 127.0.0.1
// ---------------------------------------------------------------------------

function freePort(): number {
  return 20_000 + Math.floor(Math.random() * 20_000);
}

test('SNMP client polls a real agent over UDP', async (t) => {
  const port = freePort();
  const agent = snmp.createAgent({ port, address: '127.0.0.1', disableAuthorization: true }, () => {});
  t.after(() => agent.close());
  const mib = agent.getMib();
  const scalar = (name: string, oid: string, scalarType: snmp.ObjectType) => ({
    name,
    type: snmp.MibProviderType.Scalar,
    oid,
    scalarType,
    maxAccess: snmp.MaxAccess['read-only'],
  });
  mib.registerProviders([
    scalar('sysDescr', '1.3.6.1.2.1.1.1', snmp.ObjectType.OctetString),
    scalar('sysObjectID', '1.3.6.1.2.1.1.2', snmp.ObjectType.OID),
    scalar('sysUpTime', '1.3.6.1.2.1.1.3', snmp.ObjectType.TimeTicks),
    scalar('sysName', '1.3.6.1.2.1.1.5', snmp.ObjectType.OctetString),
    {
      name: 'ifTable',
      type: snmp.MibProviderType.Table,
      oid: '1.3.6.1.2.1.2.2.1',
      maxAccess: snmp.MaxAccess['not-accessible'],
      tableColumns: [
        { number: 1, name: 'ifIndex', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
        { number: 2, name: 'ifDescr', type: snmp.ObjectType.OctetString, maxAccess: snmp.MaxAccess['read-only'] },
        { number: 3, name: 'ifType', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
        { number: 5, name: 'ifSpeed', type: snmp.ObjectType.Gauge, maxAccess: snmp.MaxAccess['read-only'] },
        { number: 8, name: 'ifOperStatus', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
        { number: 10, name: 'ifInOctets', type: snmp.ObjectType.Counter, maxAccess: snmp.MaxAccess['read-only'] },
        { number: 16, name: 'ifOutOctets', type: snmp.ObjectType.Counter, maxAccess: snmp.MaxAccess['read-only'] },
      ],
      tableIndex: [{ columnName: 'ifIndex' }],
    },
  ]);
  mib.setScalarValue('sysDescr', 'Ericsson MINI-LINK 6352');
  mib.setScalarValue('sysObjectID', '1.3.6.1.4.1.193.223.2');
  mib.setScalarValue('sysUpTime', 1000);
  mib.setScalarValue('sysName', 'ML-ORAN-02');
  mib.addTableRow('ifTable', [1, 'wan', 6, 100_000_000, 1, 4_294_967_000, 1000]);

  const target: SnmpTargetConfig = { host: '127.0.0.1', port, version: '2c', community: 'public', metrics: [] };
  const client = createNetSnmpClient(target, { timeout_ms: 1000, retries: 0 });
  t.after(() => client.close());

  const first = await pollTarget(client, target, null, 0);
  assert.equal(first.node_id, 'ML-ORAN-02');
  assert.equal(first.sys_object_id, '1.3.6.1.4.1.193.223.2');
  assert.equal(first.snapshot.ifs.get(1)?.bits, 32, 'no ifXTable: 32-bit counters');

  // The 32-bit counter wraps between the two polls
  mib.setTableSingleCell('ifTable', 10, [1], 1_000_000 - 296);
  mib.setTableSingleCell('ifTable', 16, [1], 1000 + 250_000);
  mib.setScalarValue('sysUpTime', 2000); // +10 s
  const second = await pollTarget(client, target, first.snapshot, 10_000);
  assert.equal(second.values.rx_rate_mbps, 0.8, '(2^32 - 4294967000 + 999704) bytes in 10 s = 0.8 Mbit/s');
  assert.equal(second.values.tx_rate_mbps, 0.2);
  assert.equal(second.values.capacity_mbps, 100);
  assert.equal(second.entry?.tech_type, 'microwave_18ghz');
});

test('the trap receiver accepts known communities and rejects the others', async (t) => {
  const port = freePort();
  const alarms: AlarmEvent[] = [];
  let resolveAlarm!: () => void;
  const got = new Promise<void>((r) => (resolveAlarm = r));
  const collector = new SnmpCollector(
    {
      poll_interval_sec: 3600,
      timeout_ms: 500,
      retries: 0,
      max_measurements: 1000,
      analysis_min_interval_sec: 60,
      traps: { enabled: true, port, address: '127.0.0.1', communities: ['supervision'], users: [] },
      targets: [],
    },
    {
      onCycle: () => {},
      onAlarm: (a) => {
        alarms.push(a);
        resolveAlarm();
      },
      onClear: () => 0,
    }
  );
  collector.start();
  t.after(() => collector.stop());

  const send = (community: string) =>
    new Promise<void>((resolve, reject) => {
      const s = snmp.createSession('127.0.0.1', community, { version: snmp.Version2c, trapPort: port });
      s.trap(snmp.TrapType.LinkDown, [{ oid: '1.3.6.1.2.1.2.2.1.1.4', type: snmp.ObjectType.Integer, value: 4 }], (err) => {
        s.close();
        if (err) reject(err);
        else resolve();
      });
    });

  await send('mauvaise');
  await send('supervision');
  await Promise.race([got, new Promise((_, rej) => setTimeout(() => rej(new Error('aucun trap reçu')), 3000))]);
  assert.equal(alarms.length, 1);
  assert.equal(alarms[0].code, 'LINK_DOWN:4');
  assert.equal(alarms[0].node_id, '127.0.0.1');
  const st = collector.status('test');
  assert.equal(st.traps.listening, true);
  assert.equal(st.traps.received, 1);
  assert.ok(st.traps.rejected >= 1, 'the unknown community was refused');
});
