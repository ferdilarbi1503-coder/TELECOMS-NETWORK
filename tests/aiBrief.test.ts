import test from 'node:test';
import assert from 'node:assert/strict';
import { briefError } from '../server/agents/geminiAgent.js';

test('AI summary failures are explained in French, without the technical message', () => {
  const cases: [unknown, RegExp][] = [
    [Object.assign(new Error('API error occurred'), { status: 403 }), /clé GEMINI_API_KEY/],
    [new Error('400 API error occurred: {"httpMeta":{}}'), /clé GEMINI_API_KEY/],
    [new Error('429 API error occurred'), /Quota/],
    [new Error('503 API error occurred'), /momentanément/],
    [new Error('Unable to make request: TypeError: fetch failed'), /connexion Internet/],
    [undefined, /réessayez/],
  ];
  for (const [err, expected] of cases) {
    const out = briefError(err);
    assert.match(out.message, expected);
    assert.doesNotMatch(out.message, /API error|fetch failed/);
    assert.equal(out.statusCode, 502);
  }
});
