import test from 'node:test';
import assert from 'node:assert/strict';
import { parseEquipmentLogContent } from '../server/agents/logTrainingAgent.js';
import { validateCsvClient } from '../src/utils/csvValidation.js';

const check = (content: string) => {
  const browser = validateCsvClient(new File([content], 'mesures.csv'), content);
  const server = parseEquipmentLogContent(content, 'mesures.csv', { requireCsv: true });
  return { browser, server };
};

test('CSV import accepts French power headers in the browser and on the server', () => {
  const { browser, server } = check('horodatage;equipement;puissance émise;puissance reçue\n2026-12-20T00:00:00Z;FH-TEST-1;20;-43\n');
  assert.equal(browser.ok, true);
  assert.equal(server.entries.length, 1);
  assert.equal(server.entries[0].tx_power_dbm, 20);
  assert.equal(server.entries[0].rx_power_dbm, -43);
});

test('CSV import still accepts the usual headers and partial names', () => {
  for (const header of ['timestamp,node_id,rx_power_dbm', 'date,hostname,RSL', 'date,link_id,rx_level_avg']) {
    const { browser, server } = check(`${header}\n2026-12-20T00:00:00Z,FH-TEST-1,-43\n`);
    assert.equal(browser.ok, true, header);
    assert.equal(server.entries.length, 1, header);
  }
});

test('CSV import gives the same refusal on both sides without a node or a measurement column', () => {
  const noNode = check('date,couleur,rx_power_dbm\n2026-12-20,bleu,-43\n');
  assert.ok(!noNode.browser.ok && noNode.browser.error.startsWith('Colonne d’identifiant'));
  assert.ok(noNode.server.warnings[0].startsWith('Colonne d’identifiant'));
  const noMetric = check('date,node_id,couleur\n2026-12-20,FH-TEST-1,bleu\n');
  assert.ok(!noMetric.browser.ok && noMetric.browser.error.startsWith('Aucune colonne de mesure'));
  assert.ok(noMetric.server.warnings[0].startsWith('Aucune colonne de mesure'));
});
