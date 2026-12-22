/**
 * Turns the alarm CSV written by derive_openrainer_alarms.py (";"-separated, UTF-8)
 * into the demo workbook, then checks that the application's Excel import reads it.
 *
 * Usage: npx tsx scripts/build_alarms_xlsx.ts <alarms.csv> <out.xlsx>
 */
import fs from 'node:fs';
import * as XLSX from 'xlsx';
import { ingestExcelWorkbook } from '../server/agents/excelIngest.js';

const [csvPath, xlsxPath] = process.argv.slice(2);
if (!csvPath || !xlsxPath) {
  console.error('Usage: npx tsx scripts/build_alarms_xlsx.ts <alarms.csv> <out.xlsx>');
  process.exit(1);
}

const text = fs.readFileSync(csvPath, 'utf8').replace(/^\uFEFF/, '');
const rows = text.trim().split(/\r?\n/).map((l) => l.split(';'));
const ws = XLSX.utils.aoa_to_sheet(rows);
ws['!cols'] = [20, 20, 18, 10, 16, 80, 18, 14, 12].map((wch) => ({ wch }));
const wb = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(wb, ws, 'Alarmes');
const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
fs.writeFileSync(xlsxPath, buf);

const r = ingestExcelWorkbook(buf, xlsxPath);
const sev: Record<string, number> = {};
for (const a of r.alarms) sev[a.severity] = (sev[a.severity] ?? 0) + 1;
console.log(`${xlsxPath} : ${buf.length} octets, ${rows.length - 1} lignes`);
console.log(`import : ${r.alarms.length} alarmes (${JSON.stringify(sev)}), ${r.alarms.filter((a) => a.active).length} actives`);
for (const w of r.report.warnings) console.log(`  - ${w}`);
