import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DecisionStore, MAX_HISTORY } from '../server/decisionStore.js';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'decisions-test-'));
}

test('decisions survive a restart, with their history; a cancellation is recorded too', () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, 'sous-dossier', 'decisions.json');
    const a = new DecisionStore(file);
    a.load();
    assert.equal(a.decisions.size, 0, 'no file yet: empty');

    const d = a.set('qos:ENB-4G-01:puissance', 'validée', 'fenêtre de nuit', new Date('2026-12-23T08:00:00Z'));
    assert.deepEqual(d, { status: 'validée', at: '2026-12-23T08:00:00.000Z', comment: 'fenêtre de nuit' });
    a.set('sec:compromission:GNB-5G-01', 'rejetée', '', new Date('2026-12-23T08:01:00Z'));
    a.set('qos:ENB-4G-01:puissance', null, '', new Date('2026-12-23T08:02:00Z'));
    assert.equal(a.set('inconnue', null, ''), null, 'cancelling nothing is not recorded');
    assert.equal(a.lastError, null);
    assert.ok(fs.existsSync(file), 'the folder is created');
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['decisions.json'], 'no temporary file left');

    // A new server process reads the same file
    const b = new DecisionStore(file);
    b.load();
    assert.deepEqual([...b.decisions.keys()], ['sec:compromission:GNB-5G-01']);
    assert.equal(b.decisions.get('sec:compromission:GNB-5G-01')?.status, 'rejetée');
    assert.deepEqual(
      b.recentHistory().map((h) => [h.id, h.status]),
      [
        ['qos:ENB-4G-01:puissance', null],
        ['sec:compromission:GNB-5G-01', 'rejetée'],
        ['qos:ENB-4G-01:puissance', 'validée'],
      ],
      'most recent first'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an unreadable file is set aside, never overwritten; invalid entries are skipped', () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, 'decisions.json');
    fs.writeFileSync(file, '{ pas du JSON');
    const s = new DecisionStore(file);
    s.load();
    assert.equal(s.decisions.size, 0);
    assert.match(s.lastError ?? '', /illisible/);
    assert.ok(s.setAside && fs.existsSync(s.setAside));
    assert.equal(fs.readFileSync(s.setAside, 'utf8'), '{ pas du JSON', 'the original content is kept');
    assert.equal(fs.existsSync(file), false);

    s.set('x', 'validée', '');
    assert.equal(s.lastError, null, 'the next decision writes a fresh file');

    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        decisions: { ok: { status: 'validée', at: '2026-12-23T08:00:00Z', comment: '' }, bad: { status: 'peut-être', at: 1 } },
        history: [{ id: 'ok', status: 'validée', at: '2026-12-23T08:00:00Z', comment: '' }, { id: 3 }],
      })
    );
    s.load();
    assert.deepEqual([...s.decisions.keys()], ['ok']);
    assert.equal(s.historyLength, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a write failure keeps the decision in memory and says so', () => {
  const dir = tempDir();
  try {
    // The parent "folder" is a file: the decisions file cannot be written
    const blocker = path.join(dir, 'bloque');
    fs.writeFileSync(blocker, '');
    const s = new DecisionStore(path.join(blocker, 'decisions.json'));
    s.load();
    const d = s.set('qos:A', 'validée', '');
    assert.equal(d?.status, 'validée');
    assert.equal(s.decisions.get('qos:A')?.status, 'validée', 'still applied in memory');
    assert.match(s.lastError ?? '', /non enregistrées/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the history is capped at the most recent entries', () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, 'decisions.json');
    const history = Array.from({ length: MAX_HISTORY }, (_, i) => ({ id: `h${i}`, status: 'validée', at: '2026-12-23T08:00:00Z', comment: '' }));
    fs.writeFileSync(file, JSON.stringify({ version: 1, decisions: {}, history }));
    const s = new DecisionStore(file);
    s.load();
    s.set('dernier', 'rejetée', '');
    assert.equal(s.historyLength, MAX_HISTORY);
    assert.equal(s.recentHistory(1)[0].id, 'dernier');
    assert.equal(s.recentHistory(MAX_HISTORY).at(-1)?.id, 'h1', 'the oldest entry was dropped');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
