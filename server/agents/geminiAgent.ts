import { GoogleGenAI } from '@google/genai';
import type {
  Agent1Result,
  Agent2Result,
  Agent3Result,
  GeminiAgentBrief,
} from '../../shared/types.js';

export function isGeminiConfigured(): boolean {
  return Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
}

/** What the user can do about a failed call; the library's own messages are technical and in English. */
export function briefError(err: unknown): Error & { statusCode: number } {
  const e = err as { status?: number; statusCode?: number; message?: string };
  const status = e?.status ?? e?.statusCode ?? Number(/^(\d{3})\b/.exec(e?.message ?? '')?.[1]);
  const text =
    status === 400 || status === 401 || status === 403
      ? 'Google a refusé la demande : vérifiez la clé GEMINI_API_KEY du fichier .env, puis relancez le serveur.'
      : status === 429
        ? 'Quota de la clé Google atteint : réessayez plus tard.'
        : status === 404
          ? 'Ce modèle d’IA n’est pas accessible avec cette clé.'
          : status >= 500
            ? 'Le service d’IA de Google est momentanément indisponible : réessayez plus tard.'
            : /fetch failed|unable to make request|ENOTFOUND|ECONN|timed? ?out/i.test(e?.message ?? '')
              ? 'Service d’IA injoignable : vérifiez la connexion Internet du serveur.'
              : 'La synthèse IA a échoué : réessayez.';
  return Object.assign(new Error(`Synthèse IA indisponible. ${text}`), { statusCode: 502 });
}

export async function generateGeminiBrief(
  agent1: Agent1Result,
  agent2: Agent2Result,
  agent3: Agent3Result
): Promise<GeminiAgentBrief> {
  if (!isGeminiConfigured()) {
    const err = new Error(
      "Synthèse IA indisponible : clé API non configurée sur le serveur (voir « Configuration » dans le README)."
    );
    (err as Error & { statusCode?: number }).statusCode = 503;
    throw err;
  }

  const ai = new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });

  const measured = new Map(agent1.nodes.map((n) => [n.node_id, n.latest_entry]));
  /** A measured value, never the default used when the source does not give it. */
  const given = (nodeId: string, field: 'frequency_ghz' | 'distance_km') => {
    const entry = measured.get(nodeId);
    return entry && !(entry.missing_fields ?? []).includes(field) ? (entry[field] ?? null) : null;
  };

  const digest = {
    source_logs: {
      fichier: agent1.source_name,
      origine: agent1.origin,
      lignes: agent1.total_rows_parsed,
      equipements: agent1.node_count,
      score_qualite_donnees_pct: agent1.data_quality.overall_score_pct,
      modele: agent1.training.model_name,
      entraine: agent1.training.trained,
      statut_validation: agent1.training.validation_status,
      confiance: agent1.training.confidence_level,
      rmse_mbps: agent1.training.rmse_mbps,
      r2: agent1.training.r2_score,
      rx_rmse_db: agent1.training.rx_rmse_db,
      snr_rmse_db: agent1.training.snr_rmse_db,
      prevision_rx: agent1.training.rx_forecast,
      limites: agent1.training.limitations,
    },
    simulation_theorique_ref: {
      origine: agent2.origin,
      portee: 'Gabarit générique : ses paramètres (fréquence, distance, gains) ne sont pas ceux des équipements mesurés.',
      frequence_ghz: agent2.active_params.frequency_ghz,
      distance_km: agent2.active_params.distance_km,
      technologie: agent2.active_params.tech_preset,
      fspl_db: agent2.active_simulation.fspl_db,
      rx_theorique_dbm: agent2.active_simulation.theoretical_rx_dbm,
      fade_margin_db: agent2.active_simulation.fade_margin_db,
      snr_theorique_db: agent2.active_simulation.theoretical_snr_db,
      shannon_mbps: agent2.active_simulation.shannon_capacity_mbps,
      ber_theorique: agent2.active_simulation.theoretical_ber,
      latence_mm1_ms: agent2.active_simulation.theoretical_latency_ms,
      hypotheses: agent2.active_simulation.assumptions,
    },
    bilan_anomalies: {
      statut_global: agent3.global_status,
      compteurs: agent3.counts,
      anomalies_actives: agent3.active_anomalies_count,
      seuils_utilises: agent3.thresholds_used,
      equipements_alertes: agent3.assessments
        .filter((a) => a.status !== 'normal' || a.uncertainty_status === 'insuffisant')
        .slice(0, 6)
        .map((a) => ({
          node_id: a.node_id,
          frequence_ghz: given(a.node_id, 'frequency_ghz'),
          distance_km: given(a.node_id, 'distance_km'),
          statut: a.status,
          incertitude: a.uncertainty_status,
          raisons_incertitude: a.uncertainty_reasons,
          score: a.severity_score,
          causes: a.root_causes,
          eta_critique_min: a.time_to_critical_min,
          ecarts: a.deltas
            .filter((d) => d.status !== 'normal')
            .map((d) => `${d.label}: mesuré ${d.measured}${d.unit} ${d.reference === null ? '' : `, ${d.reference_basis === 'theorique' ? 'théorique' : 'habituel'} ${d.reference}${d.unit}`}`),
        })),
    },
  };

  const model = 'gemini-helium';
  const interaction = await ai.interactions
    .create({
      model,
      store: false,
      system_instruction:
        "Tu es un ingénieur expert en télécommunications, systèmes radio — faisceaux hertziens et réseau d’accès radio 2G/3G/4G/5G (ITU-R P.530/P.838, 3GPP TR 38.901, Shannon-Hartley, M/M/1, BER) — et systèmes multi-agents IA. Analyse les résultats réels des 3 agents et produis un diagnostic préventif concis, rigoureux et actionnable en français.",
      input: `Analyse cette exécution du pipeline multi-agents télécoms et retourne le rapport JSON structuré :\n${JSON.stringify(digest, null, 2)}`,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            synthese_executive: { type: 'string' },
            diagnostic_global: { type: 'string' },
            statut_recommande: { type: 'string', enum: ['normal', 'risk', 'critique'] },
            anomalies_prioritaires: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  node_id: { type: 'string' },
                  severite: { type: 'string', enum: ['normal', 'risk', 'critique'] },
                  cause_probable: { type: 'string' },
                  action_preventive: { type: 'string' },
                  delai_intervention: { type: 'string' },
                },
                required: [
                  'node_id',
                  'severite',
                  'cause_probable',
                  'action_preventive',
                  'delai_intervention',
                ],
              },
            },
            plan_intervention: {
              type: 'array',
              items: { type: 'string' },
            },
            validation_theorique: { type: 'string' },
          },
          required: [
            'synthese_executive',
            'diagnostic_global',
            'statut_recommande',
            'anomalies_prioritaires',
            'plan_intervention',
            'validation_theorique',
          ],
        },
      },
    })
    .catch((err: unknown) => {
      throw briefError(err);
    });

  const raw = interaction.output_text?.trim();
  if (!raw) {
    throw new Error('Réponse vide renvoyée par le modèle d’IA.');
  }

  let parsed: Omit<GeminiAgentBrief, 'model' | 'generated_at'>;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Réponse illisible du modèle d’IA : réessayez.');
  }
  return {
    ...parsed,
    model,
    generated_at: new Date().toISOString(),
  };
}
