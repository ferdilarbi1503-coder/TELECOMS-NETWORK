import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import { SyslogConfigError, matchSource, parseSyslogConfig, type SyslogConfig } from '../server/syslog/syslogConfig.js';
import { parseSyslogMessage, syslogToEvents } from '../server/syslog/syslogMessage.js';
import { SyslogReceiver, type ReceivedSyslog } from '../server/syslog/syslogReceiver.js';

// Addresses from the documentation ranges (RFC 5737)

test('the example syslog configuration is valid; sources are required', () => {
  const cfg = parseSyslogConfig(JSON.parse(fs.readFileSync('config/syslog.example.json', 'utf8')));
  assert.equal(cfg.udp.enabled, true);
  assert.equal(cfg.udp.port, 5514);
  assert.equal(cfg.tcp.enabled, false);
  assert.equal(cfg.alarm_max_severity, 3);
  assert.equal(cfg.sources.length, 3);

  assert.throws(() => parseSyslogConfig({ sources: [] }), SyslogConfigError);
  assert.throws(() => parseSyslogConfig({ sources: ['pas-une-ip'] }), SyslogConfigError);
  assert.throws(() => parseSyslogConfig({ sources: ['192.0.2.0/33'] }), SyslogConfigError);
  assert.throws(() => parseSyslogConfig({ sources: ['192.0.2.1'], udp: { enabled: false } }), SyslogConfigError);
  assert.throws(() => parseSyslogConfig({ sources: ['192.0.2.1'], udp: { port: 0 } }), SyslogConfigError);
});

test('sources match exact addresses first, then IPv4 networks', () => {
  const sources = parseSyslogConfig({
    sources: [{ address: '198.51.100.0/24' }, { address: '198.51.100.7', node_id: 'ENB-4G-01' }, '2001:db8::1', '10.0.0.0/8'],
  }).sources;
  assert.equal(matchSource(sources, '198.51.100.7')?.node_id, 'ENB-4G-01');
  assert.equal(matchSource(sources, '::ffff:198.51.100.7')?.node_id, 'ENB-4G-01');
  assert.equal(matchSource(sources, '198.51.100.200')?.address, '198.51.100.0/24');
  assert.equal(matchSource(sources, '198.51.101.1'), null);
  assert.equal(matchSource(sources, '10.255.255.255')?.address, '10.0.0.0/8');
  assert.equal(matchSource(sources, '2001:DB8::1')?.address, '2001:db8::1');
  assert.equal(matchSource(sources, '192.0.2.1'), null);
});

test('syslog messages: RFC 5424, RFC 3164 with or without hostname, ISO and bare', () => {
  const now = new Date('2026-12-22T10:00:30Z');

  const a = parseSyslogMessage(
    '<38>1 2026-12-22T10:00:00Z GNB-5G-01 sshd 812 - [meta seq="1"] Failed password for admin from 203.0.113.45 port 41000 ssh2',
    now
  );
  assert.equal(a.severity, 6);
  assert.equal(a.facility, 4);
  assert.equal(a.host, 'GNB-5G-01');
  assert.equal(a.app, 'sshd');
  assert.equal(a.timestamp, '2026-12-22T10:00:00.000Z');
  assert.equal(a.device_time, true);
  assert.match(a.message, /^Failed password/);

  // A clock far off is not trusted: reception time
  const skew = parseSyslogMessage('<38>1 2020-01-01T00:00:00Z GNB-5G-01 sshd - - - hello', now);
  assert.equal(skew.timestamp, now.toISOString());
  assert.equal(skew.device_time, false);

  const b = parseSyslogMessage('<11>Dec 22 10:00:01 ENB-4G-01 cfgmgr[77]: Configuration changed by noc_ops: tilt 4 -> 5', now);
  assert.equal(b.severity, 3);
  assert.equal(b.host, 'ENB-4G-01');
  assert.equal(b.app, 'cfgmgr');
  assert.equal(b.timestamp, now.toISOString(), 'RFC 3164 has no year or zone: reception time');

  const c = parseSyslogMessage('<13>Dec  2 09:01:00 sshd[5]: Accepted password for x from 192.0.2.9', now);
  assert.equal(c.host, null, 'no hostname: the first word is the tag');
  assert.equal(c.app, 'sshd');

  const d = parseSyslogMessage('<12>2026-12-22T10:00:05+01:00 FH-RABAT-01 radio: RSL low', now);
  assert.equal(d.host, 'FH-RABAT-01');
  assert.equal(d.timestamp, '2026-12-22T09:00:05.000Z');

  const e = parseSyslogMessage('<9>link down on port 3', now);
  assert.equal(e.severity, 1);
  assert.equal(e.host, null);
  assert.equal(e.message, 'link down on port 3');

  const f = parseSyslogMessage('no header at all', now);
  assert.equal(f.severity, null);
});

test('a security message becomes a security event only; a severe message becomes an alarm', () => {
  const now = new Date('2026-12-22T10:00:30Z');
  const sec = syslogToEvents(
    parseSyslogMessage('<35>1 2026-12-22T10:00:00Z gnb sshd - - - Failed password for admin from 203.0.113.45 port 1 ssh2', now),
    'GNB-5G-01',
    '192.0.2.11',
    3,
    1
  );
  assert.equal(sec.alarm, null, 'severity err, but counted once, as a security event');
  assert.equal(sec.security?.kind, 'auth_failure');
  assert.equal(sec.security?.origin, 'syslog');
  assert.equal(sec.security?.node_id, 'GNB-5G-01');
  assert.equal(sec.security?.source_ip, '203.0.113.45');

  const err = syslogToEvents(parseSyslogMessage('<26>1 - fh radio - - - Modem unlocked on carrier 1', now), 'FH-SITE-A', '192.0.2.10', 3, 2);
  assert.equal(err.security, null);
  assert.equal(err.alarm?.severity, 'critical');
  assert.equal(err.alarm?.code, 'SYSLOG_CRIT:radio');
  assert.equal(err.alarm?.source, 'syslog de 192.0.2.10');
  assert.equal(err.alarm?.service_affecting, false, 'unknown from a syslog message');

  const info = syslogToEvents(parseSyslogMessage('<30>1 - fh radio - - - Periodic report OK', now), 'FH-SITE-A', '192.0.2.10', 3, 3);
  assert.deepEqual(info, { security: null, alarm: null });
});

test('the receiver accepts UDP and TCP from declared sources only', async () => {
  const config: SyslogConfig = {
    address: '127.0.0.1',
    // Port 0: the system picks a free port
    udp: { enabled: true, port: 0 },
    tcp: { enabled: true, port: 0 },
    sources: [{ address: '127.0.0.1', node_id: 'ENB-4G-01' }],
    alarm_max_severity: 3,
    max_events: 100,
  };
  const got: ReceivedSyslog[] = [];
  const rx = new SyslogReceiver(config, { onMessage: (m) => got.push(m) });
  await rx.start();
  const st = rx.status();
  try {
    assert.equal(st.udp.listening, true);
    assert.equal(st.tcp.listening, true);

    const udp = dgram.createSocket('udp4');
    await new Promise<void>((resolve, reject) =>
      udp.send('<38>1 - host1 sshd - - - Failed password for root from 198.51.100.23', st.udp.port, '127.0.0.1', (e) => (e ? reject(e) : resolve()))
    );
    udp.close();

    // RFC 6587: one octet-counted frame, then two LF-terminated messages, split across writes
    const framed = '<11>Dec 22 10:00:01 h2 radio: alarm A';
    const sock = net.connect(st.tcp.port, '127.0.0.1');
    await new Promise<void>((resolve) => sock.on('connect', () => resolve()));
    sock.write(`${Buffer.byteLength(framed)} ${framed}<13>Dec 22 10:00:02 h2 radio: line B\n<13>Dec 22`);
    sock.write(' 10:00:03 h2 radio: line C\n');

    const deadline = Date.now() + 3000;
    while (got.length < 4 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    sock.destroy();

    assert.equal(got.length, 4);
    const udpMsg = got.find((m) => m.transport === 'udp');
    assert.equal(udpMsg?.node_id, 'ENB-4G-01', 'the configured name wins over the syslog hostname');
    assert.equal(udpMsg?.source_address, '127.0.0.1');
    assert.deepEqual(
      got.filter((m) => m.transport === 'tcp').map((m) => m.message),
      ['radio: alarm A', 'radio: line B', 'radio: line C']
    );
    assert.equal(rx.received, 4);
    assert.equal(rx.refused, 0);
  } finally {
    rx.stop();
  }
  assert.equal(rx.status().udp.listening, false);
});

test('the receiver refuses undeclared addresses', async () => {
  const config: SyslogConfig = {
    address: '127.0.0.1',
    udp: { enabled: true, port: 0 },
    tcp: { enabled: false, port: 0 },
    sources: [{ address: '192.0.2.10' }],
    alarm_max_severity: 3,
    max_events: 100,
  };
  const got: ReceivedSyslog[] = [];
  const rx = new SyslogReceiver(config, { onMessage: (m) => got.push(m) });
  await rx.start();
  try {
    const udp = dgram.createSocket('udp4');
    await new Promise<void>((resolve, reject) =>
      udp.send('<11>hello', rx.status().udp.port, '127.0.0.1', (e) => (e ? reject(e) : resolve()))
    );
    udp.close();
    const deadline = Date.now() + 2000;
    while (rx.refused === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    assert.equal(rx.refused, 1);
    assert.equal(rx.lastRefusedAddress, '127.0.0.1');
    assert.equal(got.length, 0);
  } finally {
    rx.stop();
  }
});
