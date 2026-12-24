import type { ExcelUploadResponse, SheetKind } from '../../shared/types';
import type { InjectionFeedback } from '../components/SourcesView';
import { errorText } from './errors';

export const MAX_EXCEL_BYTES = 5 * 1024 * 1024;
export const SPREADSHEET_ACCEPT =
  '.xlsx,.xlsm,.xls,.ods,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel.sheet.macroEnabled.12,application/vnd.oasis.opendocument.spreadsheet';

export function isExcelFile(file: File): boolean {
  return /\.(xlsx|xlsm|xls|ods)$/i.test(file.name);
}

export async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

const KIND_LABELS = {
  measurements: 'mesures',
  alarms: 'alarmes',
  inventory: 'inventaire',
  kpi: 'KPI bruts',
  ignored: 'ignoré',
} as const satisfies Record<SheetKind, string>;

export function buildExcelInjectionFeedback(data: ExcelUploadResponse): InjectionFeedback {
  const r = data.import_report;
  const details: string[] = [
    `Onglets : ${r.sheets
      .map((s) => `« ${s.sheet_name} » → ${KIND_LABELS[s.kind]}${s.kind !== 'ignored' ? ` (${s.data_rows} lignes)` : ''}`)
      .join(' · ')}`,
    `${r.measurement_rows} mesure(s) · ${r.alarm_count} alarme(s) · ${r.kpi_samples} valeur(s) de KPI · ${r.equipment_count} équipement(s) détecté(s)`,
  ];
  if (data.pipeline_updated) {
    const t = data.agent1.training;
    details.push(
      t.trained
        ? `Prédiction recalculée (${t.train_samples} train / ${t.val_samples} val).`
        : 'Modèle non entraîné : trop peu de mesures chronologiques mesurées.'
    );
  }
  details.push(...r.warnings);
  const hasWarnings = r.warnings.length > 0 || r.sheets.some((s) => s.kind === 'ignored');
  return {
    type: hasWarnings ? 'warning' : 'success',
    title: data.pipeline_updated
      ? 'Classeur Excel importé et prédiction mise à jour'
      : 'Classeur Excel importé (alarmes / inventaire / KPI, sans mesure radio)',
    details,
  };
}

export async function postExcelUpload(payload: {
  file: File;
  horizonMinutes: number;
  epochs: number;
}): Promise<{ ok: true; data: ExcelUploadResponse } | { ok: false; error: string }> {
  if (payload.file.size > MAX_EXCEL_BYTES) {
    return { ok: false, error: `Fichier Excel trop volumineux (limite ${MAX_EXCEL_BYTES / 1024 / 1024} Mo).` };
  }
  if (payload.file.size === 0) return { ok: false, error: 'Le fichier Excel est vide.' };
  try {
    const res = await fetch('/api/agents/upload-excel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: payload.file.name,
        contentBase64: await fileToBase64(payload.file),
        horizonMinutes: payload.horizonMinutes,
        epochs: payload.epochs,
      }),
    });
    const data = await res.json();
    if (!res.ok) return { ok: false, error: data.error || 'Échec de l’import Excel.' };
    return { ok: true, data: data as ExcelUploadResponse };
  } catch (err) {
    return { ok: false, error: errorText(err, 'Erreur import Excel.') };
  }
}
