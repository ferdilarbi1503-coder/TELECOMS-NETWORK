export type CsvValidationResult =
  | {
      ok: true;
      rowCount: number;
      colCount: number;
      columns: string[];
      separator: ',' | ';' | '\t';
    }
  | {
      ok: false;
      error: string;
    };

export const MAX_CSV_BYTES = 4_500_000;

export function stripBom(text: string): string {
  return text.replace(/^\uFEFF/, '');
}

export function normalizeHeaderName(name: string): string {
  return stripBom(name)
    .trim()
    .replace(/^["']|["']$/g, '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

export function detectCsvSeparator(headerLine: string): ',' | ';' | '\t' {
  if (headerLine.includes('\t')) return '\t';
  if (headerLine.split(';').length > headerLine.split(',').length) return ';';
  return ',';
}

export function splitCsvLine(line: string, sep: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === sep && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result.map((v) => v.replace(/^["']|["']$/g, '').trim());
}

export function validateCsvClient(file: File, rawContent: string): CsvValidationResult {
  const content = stripBom(rawContent);
  const fileName = file.name.trim();

  if (!/\.csv$/i.test(fileName)) {
    return {
      ok: false,
      error: `Format non pris en charge (« ${file.name} »). Sélectionnez un fichier .csv.`,
    };
  }
  if (file.size === 0 || !content.trim()) {
    return {
      ok: false,
      error: `Le fichier CSV « ${file.name} » est vide.`,
    };
  }
  if (file.size > MAX_CSV_BYTES) {
    return {
      ok: false,
      error: 'Fichier CSV trop volumineux (limite 4,5 Mo).',
    };
  }

  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));

  if (lines.length === 0) {
    return {
      ok: false,
      error: `Le fichier CSV « ${file.name} » ne contient que des commentaires ou des lignes vides.`,
    };
  }

  const first = lines[0];
  if (first.startsWith('[') || first.startsWith('{')) {
    return {
      ok: false,
      error: `Fichier CSV invalide (« ${file.name} ») : contenu JSON détecté au lieu d’un tableau CSV.`,
    };
  }

  const sep = detectCsvSeparator(first);
  const rawCols = splitCsvLine(first, sep);
  const normalizedCols = rawCols.map(normalizeHeaderName);

  if (rawCols.length < 3 || first.includes('=')) {
    return {
      ok: false,
      error: `En-tête CSV invalide dans « ${file.name} » : au moins 3 colonnes séparées par virgule, point-virgule ou tabulation sont attendues.`,
    };
  }

  const hasNodeCol = normalizedCols.some((c) =>
    /^(node|node_?id|equipment|equipment_?id|equipement|equipement_?id|noeud|site|host|link|link_?id|liaison)$/.test(
      c
    )
  );
  if (!hasNodeCol) {
    return {
      ok: false,
      error: `Colonne d’identifiant équipement manquante dans « ${file.name} » (attendu : node_id, node, equipment_id, site, host ou link_id).`,
    };
  }

  const hasMetricCol = normalizedCols.some((c) =>
    /rx|tx|rsl|rsrp|rsrq|rssi|snr|sinr|osnr|throughput|debit|traffic|bitrate|ber|latency|latence/.test(
      c
    )
  );
  if (!hasMetricCol) {
    return {
      ok: false,
      error: `Aucune colonne de mesure télécoms reconnue dans « ${file.name} » (tx_power_dbm, rx_power_dbm, snr_db, throughput_mbps, ber ou latency_ms).`,
    };
  }

  if (lines.length < 2) {
    return {
      ok: false,
      error: `Le fichier CSV « ${file.name} » contient un en-tête mais aucune ligne de données.`,
    };
  }

  return {
    ok: true,
    rowCount: lines.length - 1,
    colCount: rawCols.length,
    columns: rawCols,
    separator: sep,
  };
}
