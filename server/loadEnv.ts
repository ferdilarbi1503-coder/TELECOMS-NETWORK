import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';

/** Reads `<root>/.env` when it exists. Variables already set in the environment keep their value. */
export function loadEnv(root: string, env: NodeJS.ProcessEnv = process.env): void {
  let text: string;
  try {
    text = fs.readFileSync(path.join(root, '.env'), 'utf8');
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException;
    if (code !== 'ENOENT') console.warn(`[.env] Fichier illisible, ignoré : ${message}`);
    return;
  }
  // Windows editors may add a BOM, which would hide the first variable
  for (const [name, value] of Object.entries(parseEnv(text.replace(/^\uFEFF/, '')))) {
    if (value !== undefined) env[name] ??= value;
  }
}
