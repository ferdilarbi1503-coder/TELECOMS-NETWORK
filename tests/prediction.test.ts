import test from 'node:test';
import assert from 'node:assert/strict';
import type { AlarmEvent, AlarmSeverity } from '../shared/types.js';
import {
  NetworkHistory,
  NodeHistory,
  predictProbability,
  rocAuc,
  runFailurePrediction,
  trainLogistic,
} from '../server/agents/failurePredictionAgent.js';

const HOUR = 3_600_000;
const T0 = Date.parse('2024-03-01T00:00:00Z');
let seq = 0;

function alarm(node: string, hours: number, severity: AlarmSeverity, code = 'X', clearedAfterH: number | null = 0.5): AlarmEvent {
  const raised = T0 + hours * HOUR;
  return {
    id: `A${++seq}`,
    node_id: node,
    raised_at: new Date(raised).toISOString(),
    cleared_at: clearedAfterH === null ? null : new Date(raised + clearedAfterH * HOUR).toISOString(),
    active: clearedAfterH === null,
    code,
    description: code,
    severity,
    service_affecting: severity === 'major',
    source: 'test',
  };
}

/**
 * PRECURSOR: a burst of 3 minor alarms, then a major alarm 3 h later, every 10 h.
 * NOISE: one isolated minor alarm every 5 h, never a major one.
 * The history ends with a PRECURSOR burst whose major alarm has not come yet.
 */
function scenario(): AlarmEvent[] {
  const alarms: AlarmEvent[] = [];
  for (let k = 0; k < 72; k++) {
    const h = k * 10;
    alarms.push(alarm('PRECURSOR', h, 'minor', 'BER_HIGH'), alarm('PRECURSOR', h + 0.2, 'minor', 'RSL_LOW'), alarm('PRECURSOR', h + 0.4, 'warning', 'TEMP'));
    alarms.push(alarm('PRECURSOR', h + 3, 'major', 'LOS'));
  }
  for (let h = 1; h < 730; h += 5) alarms.push(alarm('NOISE', h, 'minor', 'FAN'));
  alarms.push(alarm('PRECURSOR', 730, 'minor', 'BER_HIGH'), alarm('PRECURSOR', 730.2, 'minor', 'RSL_LOW'), alarm('PRECURSOR', 730.4, 'warning', 'TEMP'));
  return alarms.sort((a, b) => a.raised_at.localeCompare(b.raised_at));
}

test('learns that bursts of minor alarms announce a major one, and beats chance on unseen data', () => {
  const r = runFailurePrediction(scenario(), { horizonHours: 6, knownNodes: ['QUIET'] });
  assert.equal(r.status, 'trained');
  assert.ok(r.evaluation, 'evaluated on a later period');
  assert.ok(Date.parse(r.evaluation.train.to) + 6 * HOUR <= Date.parse(r.evaluation.test.from), 'no training window overlaps the test period');
  assert.ok((r.evaluation.model.auc ?? 0) > 0.85, `AUC ${r.evaluation.model.auc}`);
  assert.ok((r.evaluation.model.recall ?? 0) >= 0.8, `recall ${r.evaluation.model.recall}`);
  assert.ok((r.evaluation.model.f1 ?? 0) > (r.evaluation.baseline.f1 ?? 0), 'better than the naive rule');

  const byNode = new Map(r.nodes.map((n) => [n.node_id, n]));
  assert.equal(byNode.get('PRECURSOR')?.level, 'élevé');
  assert.ok((byNode.get('PRECURSOR')?.probability ?? 0) > (byNode.get('NOISE')?.probability ?? 1));
  assert.ok(byNode.get('PRECURSOR')!.factors.length > 0, 'explains the risk');
  assert.equal(byNode.get('QUIET')?.alarm_count, 0, 'equipment without alarms is listed, flagged as such');
  assert.equal(byNode.get('PRECURSOR')?.alarm_count, 72 * 4 + 3);
  assert.equal(r.predicted_at, new Date(T0 + 730.9 * HOUR).toISOString(), 'imported data: risk at the end of the history');
  for (const n of r.nodes) for (const f of n.factors) assert.ok(f.feature === 'hours_since_major' || f.value > 0);
});

test('features never look ahead, and the label starts strictly after t', () => {
  const t = 100;
  const h = new NodeHistory([alarm('N', t, 'major'), alarm('N', t + 0.001, 'minor'), alarm('N', t - 2, 'minor', 'Y', null)]);
  const at = T0 + t * HOUR;
  const f = h.features(at);
  assert.equal(f.major_1h, 1);
  assert.equal(f.minor_24h, 1, 'the alarm 3.6 s later is not counted');
  assert.equal(f.active_alarms, 2, 'the major one (cleared after t) and the uncleared minor one');
  assert.equal(f.hours_since_major, 0);
  assert.equal(h.failsWithin(at, HOUR), false, 'an alarm at exactly t belongs to the features, not to the label');
  assert.equal(h.failsWithin(at - 1, HOUR), true);
});

test('says so instead of guessing when there is not enough to learn', () => {
  const none = runFailurePrediction([], { knownNodes: ['A', 'B'] });
  assert.equal(none.status, 'no_alarms');
  assert.deepEqual(none.nodes.map((n) => n.probability), [null, null]);

  const few = runFailurePrediction([alarm('A', 0, 'minor'), alarm('A', 5, 'major'), alarm('A', 40, 'major'), alarm('A', 80, 'minor')], {
    horizonHours: 6,
  });
  assert.equal(few.status, 'insufficient_data');
  assert.ok(few.message?.includes('Historique insuffisant'));
  assert.equal(few.data.failures, 2);
  assert.ok(few.nodes.every((n) => n.probability === null && n.level === null));
});

test('ROC AUC and clipping to the training range', () => {
  assert.equal(rocAuc([0.1, 0.4, 0.35, 0.8], [0, 0, 1, 1]), 0.75);
  assert.equal(rocAuc([0.5, 0.5, 0.5], [0, 1, 1]), 0.5);
  assert.equal(rocAuc([0.2, 0.3], [1, 1]), null);

  const xs = [[0], [1], [2], [3], [0], [1], [2], [3]];
  const ys = [0, 0, 1, 1, 0, 1, 1, 1];
  const model = trainLogistic(xs, ys);
  assert.ok(model.weights[0] > 0);
  assert.equal(predictProbability(model, [1000]), predictProbability(model, [3]), 'no extrapolation beyond what was seen');
});

test('network context counts the other equipment in alarm, never the node itself', () => {
  const net = new NetworkHistory([
    alarm('FH-A', -5, 'major'),
    alarm('FH-A', 0, 'major'),
    alarm('FH-B', 0.5, 'critical'),
    alarm('FH-C', 0.8, 'minor'),
    alarm('FH-D', -0.5, 'minor'),
  ]);
  const t = T0 + HOUR;
  // Windows are (t - w, t]: FH-A at exactly t - 1 h is outside the 1 h window, FH-D too
  assert.deepEqual(net.features(t, 'FH-A'), { network_major_1h: 1, network_major_6h: 1, network_minor_1h: 1 });
  assert.deepEqual(net.features(t, 'FH-C'), { network_major_1h: 1, network_major_6h: 2, network_minor_1h: 0 });
  // 6 h later only FH-B (raised at 0.5 h) is still in the 6 h window
  assert.deepEqual(net.features(T0 + 6 * HOUR, 'FH-C'), { network_major_1h: 0, network_major_6h: 1, network_minor_1h: 0 });
});

test('logistic fit stays finite on separable data', () => {
  const xs = [[-2], [-1.5], [-1], [1], [1.5], [2]];
  const ys = [0, 0, 0, 1, 1, 1];
  const m = trainLogistic(xs, ys);
  assert.ok(m.weights.every(Number.isFinite) && Number.isFinite(m.bias));
  assert.ok(predictProbability(m, [2]) > 0.9 && predictProbability(m, [-2]) < 0.1);
});
