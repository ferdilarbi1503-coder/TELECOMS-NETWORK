import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AlarmEvent, EquipmentLogEntry, TeamDecision, SecurityEvent } from '../shared/types.js';
import { generateSampleEquipmentLogs } from '../server/agents/sampleLogs.js';
import { parseEquipmentLogContent, runLogTrainingAgent } from '../server/agents/logTrainingAgent.js';
import { runTheoreticalSimAgent, TECH_PRESETS } from '../server/agents/theoreticalSimAgent.js';
import { runAnomalyDetectionAgent } from '../server/agents/anomalyDetectionAgent.js';
import { runSupervisor } from '../server/agents/supervisorAgent.js';
import { runSecurityAnalysis } from '../server/agents/securityAgent.js';
import { parseSecurityLog, sampleSecurityLog, securityEventsFromAlarms } from '../server/agents/securityLog.js';

function analyse(entries: EquipmentLogEntry[], events: SecurityEvent[], decisions?: Map<string, TeamDecision>) {
  const agent1 = runLogTrainingAgent({ entries, detectedFormat: 'sample' });
  const agent3 = runAnomalyDetectionAgent(agent1, runTheoreticalSimAgent(TECH_PRESETS.microwave_18ghz, agent1));
  const supervision = runSupervisor({ sourceName: 'test', entries, agent1, agent3, alarms: [], prediction: null, equipment: [] });
  return runSecurityAnalysis({ sourceName: 'test', events, logSource: 'test.log', logSynthetic: false, entries, supervision, decisions });
}

test('Security log parser: syslog 3164 / 5424, ISO lines and CSV; only security lines kept', () => {
  const now = new Date('2026-12-23T12:00:00Z');
  const r = parseSecurityLog(
    [
      'Dec 22 02:10:00 GNB-5G-01 sshd[811]: Failed password for invalid user test from 203.0.113.9 port 4100 ssh2',
      '<38>1 2026-12-22T02:17:00Z GNB-5G-01 sshd - - - Accepted password for admin from 203.0.113.9 port 4101 ssh2',
      '2026-12-22 10:00:00 ENB-4G-01 %SYS-5-CONFIG_I: Configured from console by jdoe on vty0 (10.0.0.5)',
      '2026-12-22T10:05:00Z ENB-4G-01 cfgmgr: parameter set by jdoe: tx-power 46 -> 43 dBm',
      '2026-12-22T10:06:00Z ENB-4G-01 radio: RSL low on port 1',
      'pas une ligne de journal',
    ].join('\n'),
    now
  );
  assert.deepEqual(
    r.events.map((e) => e.kind),
    ['auth_failure', 'auth_success', 'config_change', 'config_change']
  );
  const [fail, ok, cisco, power] = r.events;
  assert.equal(fail.timestamp, '2026-12-22T02:10:00.000Z');
  assert.equal(fail.user, 'test');
  assert.equal(fail.source_ip, '203.0.113.9');
  assert.equal(ok.user, 'admin');
  assert.equal(cisco.user, 'jdoe');
  assert.equal(cisco.radio_parameter, false);
  assert.equal(power.radio_parameter, true);
  assert.equal(r.skipped, 2);

  const csv = parseSecurityLog('horodatage;equipement;message\n2026-12-22 03:00;BTS-2G-01;Porte ouverte du site\n2026-12-22 03:05;BTS-2G-01;RSL bas');
  assert.equal(csv.events.length, 1);
  assert.equal(csv.events[0].kind, 'physical_intrusion');
});

test('Security on the sample: each scenario becomes the right incident and response level', () => {
  const entries = generateSampleEquipmentLogs();
  const events = parseSecurityLog(sampleSecurityLog(entries[entries.length - 1].timestamp)).events;
  const r = analyse(entries, events);
  const by = (cat: string) => r.incidents.filter((i) => i.category === cat);

  // Password guessing then a login from the same address and a power change: compromise
  const comp = by('compromission');
  assert.equal(comp.length, 1);
  assert.deepEqual(comp[0].nodes, ['GNB-5G-01']);
  assert.equal(comp[0].severity, 'critique');
  assert.equal(comp[0].response.level, 4);
  assert.ok(comp[0].evidence.some((e) => e.includes('tx-power') && e.includes('paramètre radio')));
  assert.ok(comp[0].response.actions.some((a) => a.includes('203.0.113.45')));
  assert.equal(by('force_brute').length, 0, 'the guessing is part of the compromise');

  assert.equal(by('intrusion_physique')[0].response.level, 3, 'site opened at night');
  assert.equal(by('redemarrages')[0].nodes[0], 'NODEB-3G-01');
  assert.equal(by('snmp_auth')[0].nodes[0], 'FH-RABAT-01');
  assert.equal(by('echecs_auth')[0].response.level, 1);
  // The daytime change by a logged-in operator is not an incident
  assert.equal(by('changement_config').length, 0);

  // Jammer: sudden SNR collapse with an unchanged received level, on that cell only
  const jam = by('brouillage_volontaire');
  assert.equal(jam.length, 1);
  assert.deepEqual(jam[0].nodes, ['ENB-4G-03']);
  // Gradual co-channel interference, rain and misalignment are not jamming
  for (const id of ['GNB-5G-02', 'GNB-5G-04', 'FH-TANGER-03', 'FH-CASA-02']) {
    assert.ok(!r.incidents.some((i) => i.category === 'brouillage_volontaire' && i.nodes.includes(id)), id);
  }
  // Most severe first; no response cuts a cell
  assert.equal(r.incidents[0].severity, 'critique');
  assert.ok(r.incidents.every((i) => !/couper la cellule|arrêter la cellule/i.test(i.response.actions.join(' '))));
});

test('Security: brute force without success, night change by an unknown account, alarms and traps', () => {
  const ev = (timestamp: string, kind: SecurityEvent['kind'], extra: Partial<SecurityEvent> = {}): SecurityEvent => ({
    timestamp,
    node_id: 'ENB-4G-01',
    kind,
    source_ip: null,
    user: null,
    radio_parameter: false,
    message: kind,
    origin: 'journal',
    ...extra,
  });
  const fails = Array.from({ length: 6 }, (_, i) =>
    ev(`2026-12-22T10:0${i}:00.000Z`, 'auth_failure', { source_ip: '198.51.100.7', user: 'admin' })
  );
  const r = analyse(generateSampleEquipmentLogs(), [
    ...fails,
    ev('2026-12-22T23:30:00.000Z', 'config_change', { user: 'ghost', radio_parameter: true, message: 'frequency changed by ghost' }),
  ]);
  const bf = r.incidents.find((i) => i.category === 'force_brute')!;
  assert.equal(bf.response.level, 3);
  assert.equal(bf.severity, 'élevée');
  const change = r.incidents.find((i) => i.category === 'changement_config')!;
  assert.equal(change.severity, 'moyenne');
  assert.ok(change.evidence.some((e) => e.includes('Hors heures')));
  assert.ok(change.evidence.some((e) => e.includes('ghost')));

  const alarm = (code: string, description: string, source = 'trap SNMP de 10.0.0.1'): AlarmEvent => ({
    id: code,
    node_id: 'FH-RABAT-01',
    raised_at: '2026-12-22T10:00:00Z',
    cleared_at: null,
    active: true,
    code,
    description,
    severity: 'warning',
    service_affecting: false,
    source,
  });
  const fromAlarms = securityEventsFromAlarms([
    alarm('AUTH_FAILURE', 'Requête SNMP refusée'),
    alarm('COLD_START', 'Redémarrage à froid'),
    alarm('DOOR', 'Door open alarm', 'import Excel'),
    alarm('RSL', 'RSL dégradé ≥ 10 dB', 'import Excel'),
  ]);
  assert.deepEqual(fromAlarms.map((e) => [e.kind, e.origin]), [
    ['snmp_auth_failure', 'trap SNMP'],
    ['restart', 'trap SNMP'],
    ['physical_intrusion', 'alarme'],
  ]);
});

test('Security on real links without SNR: no jamming claimed; decisions attach', () => {
  const csv = fs.readFileSync('data/openrainer_lepida_fh_real.csv', 'utf8');
  const real = analyse(parseEquipmentLogContent(csv, 'openrainer.csv').entries, []);
  assert.equal(real.incidents.length, 0);

  const entries = generateSampleEquipmentLogs();
  const events = parseSecurityLog(sampleSecurityLog(entries[entries.length - 1].timestamp)).events;
  const id = analyse(entries, events).incidents[0].id;
  const again = analyse(entries, events, new Map([[id, { status: 'validée', at: '2026-01-01T00:00:00Z', comment: '' }]]));
  assert.equal(again.incidents.find((i) => i.id === id)!.decision?.status, 'validée');
  assert.equal(again.counts.validated, 1);
});
