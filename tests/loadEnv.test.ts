import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadEnv } from '../server/loadEnv.js';

test('.env is read, without replacing variables that are already set', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'env-test-'));
  try {
    const env: NodeJS.ProcessEnv = { SNMP_AUTOSTART: '0' };
    loadEnv(root, env); // no file: nothing changes
    assert.deepEqual(env, { SNMP_AUTOSTART: '0' });

    fs.writeFileSync(path.join(root, '.env'), '\uFEFFGEMINI_API_KEY="test-key"\r\n# comment\r\nSNMP_AUTOSTART=1\r\nSNMP_CONFIG=\r\n');
    loadEnv(root, env);
    assert.deepEqual(env, { GEMINI_API_KEY: 'test-key', SNMP_AUTOSTART: '0', SNMP_CONFIG: '' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
