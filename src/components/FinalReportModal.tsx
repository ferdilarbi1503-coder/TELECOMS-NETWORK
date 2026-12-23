import { useEffect, useMemo, useState } from 'react';
import { Check, Copy, Download, FileSpreadsheet, FileText, Printer, X } from 'lucide-react';
import type { DashboardResponse, FullPipelineResult, GeminiAgentBrief, HealthLevel } from '../../shared/types';

const SEVERITY_ROWS = [
  ['critical', 'Critiques'],
  ['major', 'Majeures'],
  ['minor', 'Mineures'],
  ['warning', 'Avertissements'],
  ['info', 'Info'],
] as const;

function levelLabel(level: HealthLevel): string {
  if (level === 'critique') return 'Critique';
  if (level === 'risk') return 'Risk';
  return 'Normal';
}

function levelClass(level: HealthLevel): string {
  if (level === 'critique') return 'text-red-700 font-semibold';
  if (level === 'risk') return 'text-amber-700 font-semibold';
  return 'text-emerald-700 font-medium';
}

function levelGlyph(level: HealthLevel): string {
  if (level === 'critique') return '■';
  if (level === 'risk') return '▲';
  return '●';
}

interface ReportAdvice {
  category: string;
  priority: 'Priorité 1' | 'Priorité 2' | 'Priorité 3';
  text: string;
}

interface PrintOptions {
  paperSize: 'A4' | 'Letter';
  orientation: 'portrait' | 'landscape';
  margin: '6mm' | '12mm' | '18mm';
  colorMode: 'color' | 'bw';
  includeAgent1: boolean;
  includeAgent2: boolean;
  includeAlarms: boolean;
  includeTable: boolean;
  includeComments: boolean;
  includeAdvice: boolean;
  includeAiBrief: boolean;
}

const DEFAULT_PRINT_OPTIONS: PrintOptions = {
  paperSize: 'A4',
  orientation: 'portrait',
  margin: '12mm',
  colorMode: 'color',
  includeAgent1: true,
  includeAgent2: true,
  includeAlarms: true,
  includeTable: true,
  includeComments: true,
  includeAdvice: true,
  includeAiBrief: true,
};

const PRINT_STYLE_ID = 'dynamic-print-page-style';

export function FinalReportModal({
  pipeline,
  aiBrief,
  onClose,
}: {
  pipeline: FullPipelineResult;
  aiBrief: GeminiAgentBrief | null;
  onClose: () => void;
}) {
  const { agent1, agent2, agent3 } = pipeline;
  const sim = agent2.active_simulation;
  const [operatorNote, setOperatorNote] = useState('');
  const [copied, setCopied] = useState(false);
  const [showPrintOptions, setShowPrintOptions] = useState(false);
  const [printOptions, setPrintOptions] = useState<PrintOptions>(DEFAULT_PRINT_OPTIONS);

  const generatedAt = useMemo(() => new Date().toISOString(), []);
  const [dashboard, setDashboard] = useState<DashboardResponse | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/dashboard', { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((d: DashboardResponse | null) => setDashboard(d))
      .catch(() => {
        /* the section is simply left out */
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const cleanup = () => {
      document.body.removeAttribute('data-print-color');
      document.getElementById(PRINT_STYLE_ID)?.remove();
    };
    window.addEventListener('afterprint', cleanup);
    return () => {
      window.removeEventListener('afterprint', cleanup);
      cleanup();
    };
  }, []);

  const handleTriggerPrint = () => {
    document.getElementById(PRINT_STYLE_ID)?.remove();
    const style = document.createElement('style');
    style.id = PRINT_STYLE_ID;
    style.textContent = `@page { size: ${printOptions.paperSize} ${printOptions.orientation}; margin: ${printOptions.margin}; }`;
    document.head.appendChild(style);
    if (printOptions.colorMode === 'bw') {
      document.body.setAttribute('data-print-color', 'bw');
    } else {
      document.body.removeAttribute('data-print-color');
    }
    setShowPrintOptions(false);
    // Let React hide the options panel before opening the browser print dialog
    window.setTimeout(() => {
      window.print();
    }, 60);
  };

  // Deterministic technical comments grounded in actual pipeline outputs
  const technicalComments = useMemo(() => {
    const comments: string[] = [];

    if (agent1.origin === 'measured_log') {
      comments.push(
        `Source analysée : mesures réelles importées (« ${agent1.source_name} », ${agent1.total_rows_parsed} relevés sur ${agent1.node_count} équipements).`
      );
    } else {
      comments.push(
        `Source analysée : jeu synthétique calibré (« ${agent1.source_name} »). Remplacez-le par des logs opérateur avant toute décision terrain.`
      );
    }

    if (agent1.data_quality.overall_score_pct < 80) {
      comments.push(
        `Qualité des données limitée (${agent1.data_quality.overall_score_pct.toFixed(1)}%) : plusieurs indicateurs clés sont absents ou aberrants, ce qui réduit la portée catégorique du diagnostic.`
      );
    }

    if (!agent1.training.trained) {
      comments.push(
        `Le modèle prédictif autorégressif n’a pas été entraîné (${agent1.training.train_samples} transitions disponibles). Les tendances affichées reposent uniquement sur des projections locales.`
      );
    } else if (agent1.training.validation_status === 'in_sample_only') {
      comments.push(
        `Le modèle AR a été ajusté sans jeu de validation hors-échantillon suffisant (in-sample uniquement).`
      );
    } else {
      comments.push(
        `Modèle AR validé hors-échantillon : RMSE = ${agent1.training.rmse_mbps ?? 'N/D'} Mbps, R² = ${agent1.training.r2_score ?? 'N/D'} (confiance : ${agent1.training.confidence_level}).`
      );
    }

    const txMismatchCount = agent3.assessments.filter((a) => {
      const txD = a.deltas.find((d) => d.metric === 'tx_power_dbm');
      return txD && txD.delta !== null && txD.delta <= -3.5;
    }).length;
    if (txMismatchCount >= Math.max(2, Math.ceil(agent3.counts.total * 0.6))) {
      comments.push(
        `Attention biais de référence possible : ${txMismatchCount}/${agent3.counts.total} équipements présentent un écart Tx ≤ −3,5 dB par rapport au preset générique (${sim.expected_tx_dbm} dBm). Vérifiez la puissance nominale réelle constructeur avant de conclure à une panne matérielle.`
      );
    }

    if (sim.saturation_warning) {
      comments.push(
        `Saturation théorique M/M/1 détectée sur le scénario de référence (ρ ≥ 0,985) : la latence réelle diverge rapidement au-delà de ce point.`
      );
    }

    const warnChecks = sim.dimensional_checks.filter((c) => c.status === 'warning');
    if (warnChecks.length > 0) {
      comments.push(
        `Point(s) d’attention sur la modélisation théorique : ${warnChecks.map((w) => w.name).join(', ')}.`
      );
    }

    if (agent3.counts.uncertain > 0) {
      comments.push(
        `${agent3.counts.uncertain}/${agent3.counts.total} équipement(s) sont marqués « incertain » (données insuffisantes ou KPI critiques absents). Évitez toute intervention lourde sans confirmation télémétrique.`
      );
    }

    return comments;
  }, [agent1, agent3, sim]);

  // Actionable advice & recommendations ordered by priority
  const recommendations = useMemo<ReportAdvice[]>(() => {
    const list: ReportAdvice[] = [];

    if (agent3.counts.critique > 0) {
      const topCrit = agent3.assessments
        .filter((a) => a.status === 'critique')
        .slice(0, 3)
        .map((a) => a.node_id)
        .join(', ');
      list.push({
        category: 'Continuité de service',
        priority: 'Priorité 1',
        text: `Vérifier immédiatement les liens critiques (${topCrit}) : contrôler le niveau Rx/Tx réel, activer la modulation adaptative (ACM) ou basculer le trafic sensible sur un chemin de secours.`,
      });
    }

    if (agent3.counts.risk > 0) {
      list.push({
        category: 'Prévention des dérives',
        priority: 'Priorité 2',
        text: `Surveiller de près les ${agent3.counts.risk} lien(s) en état « Risk » (tendance Rx/SNR/latence) et planifier une vérification préventive (pointage antenne, filtrage interférences ou délestage du trafic) avant passage en critique.`,
      });
    }

    if (agent3.counts.uncertain > 0) {
      list.push({
        category: 'Qualité télémétrique',
        priority: 'Priorité 2',
        text: `Compléter la collecte sur les ${agent3.counts.uncertain} équipement(s) incertains en ajoutant les compteurs manquants (SNR/CINR, débit, BER, latence, température) et au moins ${agent3.thresholds_used.min_samples_for_categorical} relevés chronologiques par lien.`,
      });
    }

    const inferredCount = agent2.per_node.filter((p) => p.inferred_parameters.length > 0).length;
    if (inferredCount > 0 || agent2.active_simulation.missing_parameters.length > 0) {
      list.push({
        category: 'Calibration physique',
        priority: 'Priorité 3',
        text: `Renseigner les paramètres réels constructeur (gains d’antenne Tx/Rx, facteur de bruit NF, puissance nominale, pertes connectiques et pluie locale) dans la vue « Bilan de liaison » (Équipements & mesures) pour éliminer les écarts liés aux presets par défaut.`,
      });
    }

    list.push({
      category: 'Gouvernance des seuils',
      priority: 'Priorité 3',
      text: `Adapter les seuils de décision (actuellement ΔRx ${agent3.thresholds_used.rx_delta_risk_db}/${agent3.thresholds_used.rx_delta_critique_db} dB, charge ${Math.round(agent3.thresholds_used.util_risk * 100)}/${Math.round(agent3.thresholds_used.util_critique * 100)}%, BER ${agent3.thresholds_used.ber_risk.toExponential(0)}/${agent3.thresholds_used.ber_critique.toExponential(0)}) aux SLA spécifiques de chaque technologie.`,
    });

    return list;
  }, [agent2, agent3]);

  const decisionSummary = useMemo(() => {
    if (agent3.counts.critique > 0 && agent3.counts.uncertain === agent3.counts.total) {
      return 'Décision : Vérification terrain et enrichissement télémétrique requis avant action lourde (alertes critiques détectées, mais confiance insuffisante sur tous les liens).';
    }
    if (agent3.counts.critique > 0) {
      return `Décision : Intervention préventive/corrective immédiate recommandée sur ${agent3.counts.critique} équipement(s) critique(s), avec surveillance renforcée des ${agent3.counts.risk} lien(s) à risque.`;
    }
    if (agent3.counts.risk > 0) {
      return `Décision : Surveillance proactive et maintenance planifiée recommandées sur ${agent3.counts.risk} équipement(s) en dérive avant panne.`;
    }
    return 'Décision : Maintien en exploitation nominale avec suivi périodique des indicateurs clés.';
  }, [agent3]);

  const buildMarkdown = () => {
    const lines: string[] = [
      '# Rapport Final — Prédiction & Détection d’Anomalies Télécoms',
      '',
      `- **Généré le** : ${generatedAt}`,
      `- **Source des logs** : ${agent1.source_name}`,
      `- **Origine des données** : ${agent1.origin}`,
      `- **Statut global** : ${levelLabel(agent3.global_status)}`,
      '',
      `## Décision globale`,
      decisionSummary,
      '',
      '## 1. Équipements et mesures',
      `- Lignes parsées : ${agent1.total_rows_parsed} (${agent1.node_count} équipements, ${agent1.skipped_rows} ignorées)`,
      `- Score qualité des données : ${agent1.data_quality.overall_score_pct.toFixed(1)}% (doublons : ${agent1.data_quality.duplicate_timestamps}, hors plage : ${agent1.data_quality.range_violations}, IQR aberrants : ${agent1.data_quality.iqr_outliers}, conversions unités : ${agent1.data_quality.unit_conversions_applied})`,
      `- Modèle : ${agent1.training.model_name}`,
      `- Entraînement : ${agent1.training.trained ? 'Oui' : 'Non'} · Validation : ${agent1.training.validation_status} · Confiance : ${agent1.training.confidence_level}`,
      `- RMSE débit : ${agent1.training.rmse_mbps !== null ? `${agent1.training.rmse_mbps} Mbps` : 'N/D'} · R² : ${agent1.training.r2_score !== null ? agent1.training.r2_score : 'N/D'}`,
      '',
      '## 2. Bilan de liaison théorique',
      `- Technologie de référence : ${agent2.active_params.tech_preset} (distance ${agent2.active_params.distance_km} km, fréquence ${agent2.active_params.frequency_ghz} GHz, bande ${agent2.active_params.bandwidth_mhz} MHz, modulation ${agent2.active_params.modulation}-QAM)`,
      `- Signal Rx théorique : ${sim.theoretical_rx_dbm} dBm (marge au fading : ${sim.fade_margin_db} dB)`,
      `- SNR/OSNR théorique : ${sim.theoretical_snr_db} dB · Eb/N0 : ${sim.eb_n0_db} dB`,
      `- Capacité Shannon : ${sim.shannon_capacity_mbps} Mbps · Capacité utile : ${sim.effective_capacity_mbps} Mbps`,
      `- BER théorique : ${sim.theoretical_ber.toExponential(2)} · Latence M/M/1 : ${sim.theoretical_latency_ms} ms (blocage Erlang-B : ${(sim.erlang_blocking_prob * 100).toFixed(3)}%)`,
    ];

    lines.push(
      '',
      '## 3. Anomalies et alertes',
      `- Normal : ${agent3.counts.normal} · À risque : ${agent3.counts.risk} · Critique : ${agent3.counts.critique} · Incertain : ${agent3.counts.uncertain} (Total : ${agent3.counts.total})`,
      `- Anomalies actives : ${agent3.active_anomalies_count} · Score d’écart moyen : ${agent3.avg_severity_score}/100`,
      '',
      '| Équipement | État | Incertitude | Score | Cause principale |',
      '|---|---|---|---:|---|',
      ...agent3.assessments.map(
        (a) =>
          `| ${a.node_id} | ${levelLabel(a.status)} | ${a.uncertainty_status} | ${a.severity_score.toFixed(1)} | ${a.root_causes[0]?.replace(/\|/g, '/') ?? ''} |`
      ),
      '',
      '## 4. Commentaires techniques',
      ...technicalComments.map((c) => `- ${c}`)
    );

    if (operatorNote.trim()) {
      lines.push('', '### Commentaire opérateur', operatorNote.trim());
    }

    lines.push(
      '',
      '## 5. Conseils & plan d’action recommandé',
      ...recommendations.map((r) => `- **[${r.priority} — ${r.category}]** ${r.text}`),
      '',
      '### Actions NMS prioritaires',
      ...agent3.top_actions.slice(0, 8).map(
        (act) => `- **${act.node_id}** (${act.priority}) : ${act.action} — \`${act.command}\``
      )
    );

    if (aiBrief) {
      lines.push(
        '',
        `## 6. Synthèse IA complémentaire (${aiBrief.model})`,
        aiBrief.synthese_executive,
        '',
        aiBrief.diagnostic_global
      );
    }

    return lines.join('\n');
  };

  const triggerDownload = (filename: string, content: string, mime: string) => {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(buildMarkdown());
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  const csvCell = (val: unknown): string => {
    const raw = String(val ?? '');
    // Prevent spreadsheet formula evaluation when text comes from logs or operator input
    const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
    return `"${safe.replace(/"/g, '""')}"`;
  };

  const handleExportCsv = () => {
    const rows: string[][] = [
      ['section', 'cle_ou_equipement', 'etat_ou_valeur', 'incertitude_ou_detail', 'score', 'cause_ou_commentaire', 'action_ou_conseil', 'commande_nms'],
      ['synthese', 'Date génération (UTC)', generatedAt],
      ['synthese', 'Source des logs', agent1.source_name],
      ['synthese', 'Origine des données', agent1.origin],
      ['synthese', 'Statut global', levelLabel(agent3.global_status)],
      ['synthese', 'Décision globale', decisionSummary],
      ['synthese', 'Lignes parsées', String(agent1.total_rows_parsed), `${agent1.node_count} équipements, ${agent1.skipped_rows} ignorée(s)`],
      ['synthese', 'Score qualité (%)', agent1.data_quality.overall_score_pct.toFixed(1)],
      ['synthese', 'Modèle AR entraîné', agent1.training.trained ? 'Oui' : 'Non', agent1.training.validation_status],
      ['synthese', 'Confiance modèle', agent1.training.confidence_level],
      ['synthese', 'RMSE débit (Mbps)', agent1.training.rmse_mbps !== null ? String(agent1.training.rmse_mbps) : 'N/D'],
      ['synthese', 'Score R²', agent1.training.r2_score !== null ? String(agent1.training.r2_score) : 'N/D'],
      ['simulation', 'Technologie référence', agent2.active_params.tech_preset, `${agent2.active_params.distance_km} km, ${agent2.active_params.frequency_ghz} GHz, ${agent2.active_params.bandwidth_mhz} MHz, ${agent2.active_params.modulation}-QAM`],
      ['simulation', 'Rx théorique (dBm)', String(sim.theoretical_rx_dbm), `Marge fading ${sim.fade_margin_db} dB`],
      ['simulation', 'SNR/OSNR théorique (dB)', String(sim.theoretical_snr_db), `Eb/N0 ${sim.eb_n0_db} dB`],
      ['simulation', 'Capacité Shannon (Mbps)', String(sim.shannon_capacity_mbps), `Utile ${sim.effective_capacity_mbps} Mbps`],
      ['simulation', 'BER théorique', sim.theoretical_ber.toExponential(2), `Latence M/M/1 ${sim.theoretical_latency_ms} ms`],
      ['synthese', 'Comptage états', `Critique: ${agent3.counts.critique} | Risk: ${agent3.counts.risk} | Normal: ${agent3.counts.normal} | Incertain: ${agent3.counts.uncertain}`],
    ];

    for (const a of agent3.assessments) {
      const topAction = a.preventive_actions[0];
      rows.push([
        'equipement',
        a.node_id,
        levelLabel(a.status),
        a.uncertainty_status,
        a.severity_score.toFixed(1),
        a.root_causes[0] ?? '',
        topAction?.action ?? '',
        topAction?.command ?? '',
      ]);
    }

    for (const comment of technicalComments) {
      rows.push(['commentaire_technique', 'Observation', '', '', '', comment]);
    }

    if (operatorNote.trim()) {
      rows.push(['commentaire_operateur', 'Opérateur', '', '', '', operatorNote.trim()]);
    }

    for (const rec of recommendations) {
      rows.push(['conseil', rec.category, rec.priority, '', '', '', rec.text]);
    }

    if (aiBrief) {
      rows.push(['synthese_ia', aiBrief.model, levelLabel(aiBrief.statut_recommande), '', '', aiBrief.synthese_executive, aiBrief.diagnostic_global]);
    }

    const csvContent =
      '\uFEFF' + rows.map((r) => r.map((cell) => csvCell(cell)).join(';')).join('\r\n');

    triggerDownload(
      `rapport_final_telecoms_${generatedAt.slice(0, 10)}.csv`,
      csvContent,
      'text/csv;charset=utf-8'
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4 print-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="final-report-title"
    >
      <div className="bg-white border border-slate-200 rounded-lg w-full max-w-5xl max-h-[90vh] flex flex-col overflow-hidden print-modal-panel">
        {/* Modal Header */}
        <div className="px-6 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 bg-slate-50">
          <div className="flex items-center gap-2.5">
            <FileText className="w-5 h-5 text-blue-700 shrink-0" />
            <div>
              <h2 id="final-report-title" className="text-base font-semibold text-slate-900">
                Rapport Final — Synthèse, Décision &amp; Conseils
              </h2>
              <p className="text-[11px] font-mono text-slate-500">
                Généré le {generatedAt.slice(0, 19).replace('T', ' ')} UTC · Source :{' '}
                {agent1.source_name}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 print-hide">
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-100 cursor-pointer"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-emerald-700" /> : <Copy className="w-3.5 h-3.5" />}
              {copied ? 'Copié' : 'Copier'}
            </button>
            <button
              type="button"
              onClick={handleExportCsv}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-100 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              Export .csv
            </button>
            <a
              href="/api/report/maintenance.xlsx"
              download
              title="Classeur Excel : synthèse, équipements, actions préventives, alarmes, prédiction de pannes, énergie et sécurité avec les décisions de l’équipe"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-100 cursor-pointer"
            >
              <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-700" />
              Export Excel
            </a>
            <button
              type="button"
              onClick={() => setShowPrintOptions((prev) => !prev)}
              aria-expanded={showPrintOptions}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 cursor-pointer"
            >
              <Printer className="w-3.5 h-3.5" />
              Imprimer / Options
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Fermer le rapport"
              className="p-1.5 text-slate-500 hover:text-slate-900 rounded-md hover:bg-slate-200 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Configurable Print Options Drawer */}
        {showPrintOptions && (
          <div className="px-6 py-4 border-b border-blue-200 bg-blue-50/60 space-y-3 text-xs print-hide">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-semibold text-slate-900">
                Options d’impression
              </div>
              <span className="text-[11px] text-slate-600">
                Ajustez la mise en page avant d’ouvrir la boîte de dialogue d’impression du navigateur.
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-slate-700 block">Format papier</span>
                <select
                  value={printOptions.paperSize}
                  onChange={(e) =>
                    setPrintOptions((prev) => ({
                      ...prev,
                      paperSize: e.target.value as 'A4' | 'Letter',
                    }))
                  }
                  className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-md text-xs"
                >
                  <option value="A4">A4 (210 × 297 mm)</option>
                  <option value="Letter">Letter (216 × 279 mm)</option>
                </select>
              </label>

              <label className="space-y-1">
                <span className="text-[11px] font-medium text-slate-700 block">Orientation</span>
                <select
                  value={printOptions.orientation}
                  onChange={(e) =>
                    setPrintOptions((prev) => ({
                      ...prev,
                      orientation: e.target.value as 'portrait' | 'landscape',
                    }))
                  }
                  className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-md text-xs"
                >
                  <option value="portrait">Portrait</option>
                  <option value="landscape">Paysage</option>
                </select>
              </label>

              <label className="space-y-1">
                <span className="text-[11px] font-medium text-slate-700 block">Marges</span>
                <select
                  value={printOptions.margin}
                  onChange={(e) =>
                    setPrintOptions((prev) => ({
                      ...prev,
                      margin: e.target.value as '6mm' | '12mm' | '18mm',
                    }))
                  }
                  className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-md text-xs"
                >
                  <option value="6mm">Étroites (6 mm)</option>
                  <option value="12mm">Normales (12 mm)</option>
                  <option value="18mm">Larges (18 mm)</option>
                </select>
              </label>

              <label className="space-y-1">
                <span className="text-[11px] font-medium text-slate-700 block">Couleur</span>
                <select
                  value={printOptions.colorMode}
                  onChange={(e) =>
                    setPrintOptions((prev) => ({
                      ...prev,
                      colorMode: e.target.value as 'color' | 'bw',
                    }))
                  }
                  className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-md text-xs"
                >
                  <option value="color">Couleur</option>
                  <option value="bw">Noir et blanc</option>
                </select>
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[11px] text-slate-700">
              <span className="font-medium text-slate-800">Sections incluses :</span>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={printOptions.includeAgent1}
                  onChange={(e) =>
                    setPrintOptions((prev) => ({ ...prev, includeAgent1: e.target.checked }))
                  }
                />
                Équipements &amp; mesures
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={printOptions.includeAgent2}
                  onChange={(e) =>
                    setPrintOptions((prev) => ({ ...prev, includeAgent2: e.target.checked }))
                  }
                />
                Bilan de liaison
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={printOptions.includeAlarms}
                  onChange={(e) =>
                    setPrintOptions((prev) => ({ ...prev, includeAlarms: e.target.checked }))
                  }
                />
                Alarmes &amp; prédiction
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={printOptions.includeTable}
                  onChange={(e) =>
                    setPrintOptions((prev) => ({ ...prev, includeTable: e.target.checked }))
                  }
                />
                Tableau équipements
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={printOptions.includeComments}
                  onChange={(e) =>
                    setPrintOptions((prev) => ({ ...prev, includeComments: e.target.checked }))
                  }
                />
                Commentaires
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={printOptions.includeAdvice}
                  onChange={(e) =>
                    setPrintOptions((prev) => ({ ...prev, includeAdvice: e.target.checked }))
                  }
                />
                Conseils &amp; NMS
              </label>
              {aiBrief && (
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={printOptions.includeAiBrief}
                    onChange={(e) =>
                      setPrintOptions((prev) => ({ ...prev, includeAiBrief: e.target.checked }))
                    }
                  />
                  Synthèse IA
                </label>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setShowPrintOptions(false)}
                className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-100 cursor-pointer"
              >
                Annuler
              </button>
              <button
                type="button"
                onClick={handleTriggerPrint}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 cursor-pointer"
              >
                <Printer className="w-3.5 h-3.5" />
                Lancer l’impression
              </button>
            </div>
          </div>
        )}

        {/* Scrollable Report Body */}
        <div className="p-6 overflow-y-auto space-y-6 text-xs text-slate-700 print-expand print:p-2">
          {/* Executive Decision Banner */}
          <div className="border border-slate-200 rounded-lg p-4 bg-slate-50 space-y-1.5 print-avoid-break">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-slate-900 text-sm">
                Décision opérationnelle globale
              </span>
              <span className={`text-sm ${levelClass(agent3.global_status)}`}>
                {levelGlyph(agent3.global_status)} {levelLabel(agent3.global_status)}
              </span>
            </div>
            <p className="text-slate-700 leading-relaxed">{decisionSummary}</p>
          </div>

          {/* Summary KPI Grid */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 border border-slate-200 rounded-lg p-4">
            <div>
              <div className="text-slate-500">Logs analysés (Qualité)</div>
              <div className="text-base font-mono font-semibold text-slate-900 mt-0.5">
                {agent1.total_rows_parsed} ({agent1.data_quality.overall_score_pct.toFixed(0)}%)
              </div>
              <div className="text-[11px] text-slate-500">
                {agent1.node_count} équipements · {agent1.origin}
              </div>
            </div>
            <div>
              <div className="text-slate-500">Simulation théorique</div>
              <div className="text-base font-mono font-semibold text-slate-900 mt-0.5">
                {sim.shannon_capacity_mbps.toFixed(0)} Mbps
              </div>
              <div className="text-[11px] text-slate-500">
                Rx {sim.theoretical_rx_dbm.toFixed(1)} dBm · SNR {sim.theoretical_snr_db.toFixed(1)} dB
              </div>
            </div>
            <div>
              <div className="text-slate-500">États détectés</div>
              <div className="text-base font-mono font-semibold text-slate-900 mt-0.5">
                {agent3.counts.critique}C · {agent3.counts.risk}R · {agent3.counts.normal}N
              </div>
              <div className="text-[11px] text-slate-500">
                Incertains : {agent3.counts.uncertain}/{agent3.counts.total}
              </div>
            </div>
            <div>
              <div className="text-slate-500">Modèle prédictif</div>
              <div className="text-base font-mono font-semibold text-slate-900 mt-0.5">
                {agent1.training.trained
                  ? `R² ${agent1.training.r2_score !== null ? agent1.training.r2_score.toFixed(3) : 'N/D'}`
                  : 'Non entraîné'}
              </div>
              <div className="text-[11px] text-slate-500">
                Confiance : {agent1.training.confidence_level}
              </div>
            </div>
          </div>

          {/* Alarms and failure prediction */}
          {printOptions.includeAlarms && dashboard && (
            <div className="border border-slate-200 rounded-lg p-4 space-y-3 print-avoid-break">
              <h3 className="text-sm font-semibold text-slate-900">Alarmes et prédiction de pannes</h3>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-[11px]">
                <div className="space-y-1">
                  <div className="font-medium text-slate-900">
                    Alarmes : {dashboard.alarms.total} dont {dashboard.alarms.active} active(s)
                  </div>
                  <ul className="space-y-0.5">
                    {SEVERITY_ROWS.map(([key, label]) => (
                      <li key={key} className="flex justify-between gap-2">
                        <span>{label} (actives / total)</span>
                        <span className="font-mono">
                          {dashboard.alarms.active_by_severity[key]} / {dashboard.alarms.by_severity[key]}
                        </span>
                      </li>
                    ))}
                    <li className="flex justify-between gap-2">
                      <span>Actives à impact service</span>
                      <span className="font-mono">{dashboard.alarms.active_service_affecting}</span>
                    </li>
                  </ul>
                </div>
                <div className="space-y-1">
                  <div className="font-medium text-slate-900">
                    Risque de panne à {dashboard.prediction.horizon_h} h
                    {dashboard.prediction.status === 'trained' ? ` : ${dashboard.prediction.high_risk} équipement(s) à risque élevé` : ''}
                  </div>
                  {dashboard.prediction.status === 'trained' ? (
                    <>
                      <ul className="space-y-0.5">
                        {dashboard.prediction.top_risk.map((n) => (
                          <li key={n.node_id} className="flex justify-between gap-2">
                            <span className="font-mono truncate" title={n.node_id}>
                              {n.node_id}
                            </span>
                            <span className="font-mono shrink-0">
                              {Math.round((n.probability ?? 0) * 100)} % · {n.level}
                            </span>
                          </li>
                        ))}
                      </ul>
                      <p className="text-slate-500">
                        F1 en test {dashboard.prediction.f1 ?? '—'} (règle naïve {dashboard.prediction.baseline_f1 ?? '—'}) · AUC{' '}
                        {dashboard.prediction.auc ?? '—'}
                        {dashboard.prediction.reliable === false ? ' · indicatif' : ''}. Calculé pour le{' '}
                        {dashboard.prediction.predicted_at.slice(0, 16).replace('T', ' ')} UTC.
                      </p>
                    </>
                  ) : (
                    <p className="text-slate-500">
                      {dashboard.prediction.status === 'no_alarms' ? 'Aucune alarme pour apprendre.' : 'Historique d’alarmes insuffisant.'}
                    </p>
                  )}
                </div>
                <div className="space-y-1">
                  <div className="font-medium text-slate-900">Équipements les plus en alarme</div>
                  <ul className="space-y-0.5">
                    {dashboard.alarms.top_equipment.map((e) => (
                      <li key={e.node_id} className="flex justify-between gap-2">
                        <span className="font-mono truncate" title={e.node_id}>
                          {e.node_id}
                        </span>
                        <span className="font-mono shrink-0">
                          {e.active_alarms} / {e.major_alarms} / {e.alarms}
                        </span>
                      </li>
                    ))}
                  </ul>
                  {dashboard.alarms.top_equipment.length > 0 && (
                    <p className="text-slate-500">actives / majeures ou critiques / total</p>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* 1 & 2 Side-by-Side Syntheses */}
          {(printOptions.includeAgent1 || printOptions.includeAgent2) && (
            <div
              className={`grid grid-cols-1 gap-4 ${
                printOptions.includeAgent1 && printOptions.includeAgent2 ? 'md:grid-cols-2' : ''
              }`}
            >
              {printOptions.includeAgent1 && (
                <div className="border border-slate-200 rounded-lg p-4 space-y-2 print-avoid-break">
                  <h3 className="text-sm font-semibold text-slate-900">
                    1. Équipements &amp; mesures
                  </h3>
                  <ul className="space-y-1 text-[11px]">
                    <li>
                      Format : <span className="font-mono">{agent1.detected_format}</span> · Horizon :{' '}
                      <span className="font-mono">+{agent1.horizon_minutes} min</span>
                    </li>
                    <li>
                      Validation : <span className="font-mono">{agent1.training.validation_status}</span>{' '}
                      ({agent1.training.train_samples} train / {agent1.training.val_samples} val)
                    </li>
                    <li>
                      RMSE débit :{' '}
                      <span className="font-mono">
                        {agent1.training.rmse_mbps !== null
                          ? `${agent1.training.rmse_mbps} Mbps`
                          : 'N/D'}
                      </span>{' '}
                      · RMSE Rx :{' '}
                      <span className="font-mono">
                        {agent1.training.rx_rmse_db !== null
                          ? `${agent1.training.rx_rmse_db} dB`
                          : 'N/D'}
                      </span>
                    </li>
                    <li>
                      Anomalies de données : {agent1.data_quality.duplicate_timestamps} doublons,{' '}
                      {agent1.data_quality.range_violations} hors plage,{' '}
                      {agent1.data_quality.iqr_outliers} IQR aberrants,{' '}
                      {agent1.data_quality.unit_conversions_applied} conversions.
                    </li>
                  </ul>
                </div>
              )}

              {printOptions.includeAgent2 && (
                <div className="border border-slate-200 rounded-lg p-4 space-y-2 print-avoid-break">
                  <h3 className="text-sm font-semibold text-slate-900">
                    2. Bilan de liaison théorique
                  </h3>
                  <ul className="space-y-1 text-[11px]">
                    <li>
                      Référence : <span className="font-mono">{agent2.active_params.tech_preset}</span> (
                      {agent2.active_params.distance_km} km, {agent2.active_params.frequency_ghz} GHz,{' '}
                      {agent2.active_params.bandwidth_mhz} MHz, {agent2.active_params.modulation}-QAM)
                    </li>
                    <li>
                      Marge au fading : <span className="font-mono">{sim.fade_margin_db} dB</span> ·
                      Débit utile : <span className="font-mono">{sim.effective_capacity_mbps} Mbps</span>
                    </li>
                    <li>
                      BER AWGN : <span className="font-mono">{sim.theoretical_ber.toExponential(2)}</span>{' '}
                      · Latence M/M/1 : <span className="font-mono">{sim.theoretical_latency_ms} ms</span>{' '}
                      · Erlang-B :{' '}
                      <span className="font-mono">{(sim.erlang_blocking_prob * 100).toFixed(3)}%</span>
                    </li>
                  </ul>
                </div>
              )}
            </div>
          )}

          {/* 3. Equipment Verdict Table */}
          {printOptions.includeTable && (
            <div className="border border-slate-200 rounded-lg overflow-hidden print-expand">
              <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 font-semibold text-slate-900 text-sm">
                3. Synthèse des décisions par équipement ({agent3.counts.total})
              </div>
              <div className="overflow-x-auto max-h-60 overflow-y-auto print-expand">
                <table className="w-full text-[11px] border-collapse">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 sticky top-0 print:static">
                    <tr>
                      <th className="text-left px-3 py-2 font-medium">Équipement</th>
                      <th className="text-left px-2 py-2 font-medium">État</th>
                      <th className="text-left px-2 py-2 font-medium">Incertitude</th>
                      <th className="text-right px-2 py-2 font-medium">Score</th>
                      <th className="text-left px-3 py-2 font-medium">Cause probable</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {agent3.assessments.map((a) => (
                      <tr key={a.node_id}>
                        <td className="px-3 py-1.5 font-mono font-medium text-slate-900">
                          {a.node_id}
                        </td>
                        <td className={`px-2 py-1.5 whitespace-nowrap ${levelClass(a.status)}`}>
                          {levelGlyph(a.status)} {levelLabel(a.status)}
                        </td>
                        <td className="px-2 py-1.5 text-slate-600">{a.uncertainty_status}</td>
                        <td className="px-2 py-1.5 text-right font-mono">{a.severity_score.toFixed(1)}</td>
                        <td className="px-3 py-1.5 text-slate-600">{a.root_causes[0]}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* 4. Comments */}
          {printOptions.includeComments && (
            <div className="border border-slate-200 rounded-lg p-4 space-y-3 print-avoid-break">
              <h3 className="text-sm font-semibold text-slate-900">
                4. Commentaires techniques
              </h3>
              <ul className="list-disc list-inside space-y-1 text-[11px] text-slate-700 leading-relaxed">
                {technicalComments.map((c, i) => (
                  <li key={i}>{c}</li>
                ))}
              </ul>
              <div className="space-y-1 pt-2 border-t border-slate-100 print-hide">
                <label htmlFor="operator-note" className="text-[11px] font-medium text-slate-700 block">
                  Commentaire opérateur / observations terrain (inclus dans l’export et l’impression)
                </label>
                <textarea
                  id="operator-note"
                  rows={2}
                  value={operatorNote}
                  onChange={(e) => setOperatorNote(e.target.value)}
                  placeholder="Ex. : Épisode pluvieux confirmé sur le secteur Nord, intervention pointage prévue demain..."
                  className="w-full p-2 text-xs border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                />
              </div>
              {operatorNote.trim() && (
                <div className="hidden print:block pt-2 border-t border-slate-100 text-[11px] space-y-0.5">
                  <div className="font-semibold text-slate-900">Commentaire opérateur</div>
                  <p className="text-slate-700 whitespace-pre-wrap">{operatorNote.trim()}</p>
                </div>
              )}
            </div>
          )}

          {/* 5. Advice & Recommendations */}
          {printOptions.includeAdvice && (
            <div className="border border-slate-200 rounded-lg p-4 space-y-3 print-avoid-break">
              <h3 className="text-sm font-semibold text-slate-900">
                5. Conseils &amp; recommandations prioritaires
              </h3>
              <div className="divide-y divide-slate-100">
                {recommendations.map((rec, i) => (
                  <div key={i} className="py-2 first:pt-0 last:pb-0 space-y-0.5 text-[11px]">
                    <div className="font-semibold text-slate-900">
                      {rec.priority} · {rec.category}
                    </div>
                    <p className="text-slate-700 leading-relaxed">{rec.text}</p>
                  </div>
                ))}
              </div>
              {agent3.top_actions.length > 0 && (
                <div className="pt-2 border-t border-slate-200 space-y-1.5">
                  <div className="font-semibold text-slate-900 text-[11px]">
                    Commandes NMS préventives sélectionnées
                  </div>
                  {agent3.top_actions.slice(0, 5).map((act, i) => (
                    <div key={i} className="text-[11px] space-y-0.5">
                      <div>
                        <span className="font-mono font-medium text-slate-900">{act.node_id}</span>{' '}
                        — {act.action}
                      </div>
                      <div className="font-mono text-[10px] text-blue-800 bg-slate-50 border border-slate-200 rounded px-2 py-1 overflow-x-auto">
                        {act.command}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Optional Gemini AI brief if previously generated */}
          {aiBrief && printOptions.includeAiBrief && (
            <div className="border border-slate-200 rounded-lg p-4 space-y-2 bg-slate-50 print-avoid-break">
              <h3 className="text-sm font-semibold text-slate-900">
                6. Synthèse IA complémentaire ({aiBrief.model})
              </h3>
              <p className="text-[11px] leading-relaxed">{aiBrief.synthese_executive}</p>
              <p className="text-[11px] text-slate-600 leading-relaxed">{aiBrief.diagnostic_global}</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
