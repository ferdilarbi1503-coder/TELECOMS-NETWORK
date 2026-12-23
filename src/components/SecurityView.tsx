import { Fragment, useEffect, useRef, useState } from 'react';
import { Check, FileUp, Info, ListTree, ShieldCheck, X } from 'lucide-react';
import type {
  TeamDecision,
  SecurityEventKind,
  SecurityIncident,
  SecurityReport,
  SecurityUploadResponse,
} from '../../shared/types';

const SEVERITY_STYLE: Record<SecurityIncident['severity'], string> = {
  critique: 'bg-red-700 text-white',
  élevée: 'bg-amber-500 text-white',
  moyenne: 'bg-blue-100 text-blue-900',
  faible: 'bg-slate-100 text-slate-600',
};

const LEVEL_STYLE: Record<number, string> = {
  4: 'border-red-300 text-red-800 bg-red-50',
  3: 'border-amber-300 text-amber-900 bg-amber-50',
  2: 'border-blue-200 text-blue-900 bg-blue-50',
  1: 'border-slate-200 text-slate-600 bg-slate-50',
};

const KIND_LABEL: Record<SecurityEventKind, string> = {
  auth_failure: 'Échec de connexion',
  auth_success: 'Connexion réussie',
  snmp_auth_failure: 'SNMP refusé',
  config_change: 'Changement de configuration',
  restart: 'Redémarrage',
  physical_intrusion: 'Accès au site',
};

const when = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;

/** Security: incidents from logs, alarms and radio measurements, with graduated responses. */
export function SecurityView({ refreshKey }: { refreshKey: string }) {
  const [result, setResult] = useState<SecurityReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [showEvents, setShowEvents] = useState(false);
  const [append, setAppend] = useState(false);
  const [reload, setReload] = useState(0);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch('/api/security', { signal: controller.signal });
        if (!res.ok) throw new Error('Analyse de sécurité indisponible.');
        setResult(await res.json());
        setError(null);
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Erreur réseau');
      }
    })();
    return () => controller.abort();
  }, [refreshKey, reload]);

  // While syslog arrives live, new events can open incidents: refresh every 15 s
  const live = result?.syslog.running ?? false;
  useEffect(() => {
    if (!live) return;
    const id = setInterval(() => setReload((n) => n + 1), 15000);
    return () => clearInterval(id);
  }, [live]);

  const upload = async (file: File) => {
    setNotice(null);
    try {
      const content = await file.text();
      const res = await fetch('/api/security/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileName: file.name, content, mode: append ? 'append' : 'replace' }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error ?? 'Import refusé.');
      const r = body as SecurityUploadResponse;
      setNotice(
        `${r.accepted} événement(s) de sécurité importé(s) depuis ${file.name}${r.skipped ? ` ; ${r.skipped} ligne(s) ignorée(s)` : ''}.${r.warnings.length ? ` ${r.warnings.join(' ')}` : ''}`
      );
      setError(null);
      setReload((n) => n + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur réseau');
    } finally {
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const decide = async (inc: SecurityIncident, status: TeamDecision['status'] | null) => {
    setPending(inc.id);
    try {
      const res = await fetch('/api/security/decision', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: inc.id, status }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error ?? 'Décision non enregistrée.');
      // Kept in memory but not written to the decisions file: say so
      setError(body?.warning ?? null);
      setResult((prev) => {
        if (!prev) return prev;
        const incidents = prev.incidents.map((i) => (i.id === inc.id ? { ...i, decision: body.decision } : i));
        return {
          ...prev,
          incidents,
          counts: {
            ...prev.counts,
            validated: incidents.filter((i) => i.decision?.status === 'validée').length,
            rejected: incidents.filter((i) => i.decision?.status === 'rejetée').length,
          },
        };
      });
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur réseau');
    } finally {
      setPending(null);
    }
  };

  return (
    <div className="space-y-5 text-xs">
      <div className="border-b border-slate-200 pb-4 space-y-1 max-w-4xl">
        <h1 className="text-xl font-semibold tracking-tight text-slate-900 inline-flex items-center gap-2">
          <ShieldCheck className="w-5 h-5 text-blue-700" aria-hidden />
          Sécurité
        </h1>
        <p className="text-slate-600">
          Détecte les intrusions et les comportements suspects dans les journaux des équipements, les alarmes et les traps
          SNMP — tentatives de connexion, compte compromis, changements de configuration, redémarrages, accès au site — et
          le brouillage dans les mesures radio. Chaque incident reçoit une réponse graduée que l’équipe valide ; rien n’est
          appliqué automatiquement.
        </p>
      </div>

      {error && <div className="bg-red-50 border border-red-200 text-red-800 rounded-md px-4 py-2.5">{error}</div>}
      {notice && <div className="bg-emerald-50 border border-emerald-200 text-emerald-900 rounded-md px-4 py-2.5">{notice}</div>}
      {!result && !error && <div className="h-36 bg-white border border-slate-200 rounded-lg animate-pulse" />}

      {result && (
        <>
          <div className="bg-white border border-slate-200 rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3">
            <div className="text-slate-700">
              <span className="font-semibold text-slate-900">Journal de sécurité : </span>
              {result.log_source ? (
                <>
                  {result.log_source}
                  {result.log_synthetic && (
                    <span className="ml-1.5 px-1.5 py-0.5 rounded bg-amber-100 text-amber-900">démonstration, généré</span>
                  )}
                </>
              ) : result.syslog.running || result.syslog.events > 0 ? (
                <span className="text-slate-500">aucun importé</span>
              ) : (
                <span className="text-slate-500">aucun importé (alarmes, traps SNMP et mesures radio seulement)</span>
              )}
              {(result.syslog.running || result.syslog.events > 0) && (
                <span className="ml-1.5 px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-800">
                  syslog en direct{result.syslog.running ? '' : ' (arrêté)'} : {result.syslog.events} événement(s)
                </span>
              )}
              <span className="text-slate-500"> · {result.counts.events} événement(s)</span>
            </div>
            <div className="flex items-center gap-3">
              <label className="inline-flex items-center gap-1.5 text-slate-600 cursor-pointer">
                <input type="checkbox" checked={append} onChange={(e) => setAppend(e.target.checked)} />
                Ajouter au journal actuel
              </label>
              <input
                ref={fileRef}
                type="file"
                accept=".log,.txt,.csv,.syslog"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void upload(f);
                }}
              />
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-slate-300 text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                <FileUp className="w-3.5 h-3.5" aria-hidden />
                Importer un journal
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
            {(
              [
                ['Critiques', result.counts.critique, 'text-red-700'],
                ['Élevés', result.counts.elevee, 'text-amber-700'],
                ['Moyens', result.counts.moyenne, 'text-slate-900'],
                ['Faibles', result.counts.faible, 'text-slate-900'],
              ] as [string, number, string][]
            ).map(([label, value, tone]) => (
              <div key={label} className="bg-white border border-slate-200 rounded-lg p-4">
                <div className="text-slate-500">Incidents {label.toLowerCase()}</div>
                <div className={`text-2xl font-mono font-semibold mt-0.5 ${value > 0 ? tone : 'text-slate-900'}`}>{value}</div>
              </div>
            ))}
            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="text-slate-500 inline-flex items-center gap-1.5">
                <Check className="w-3.5 h-3.5" aria-hidden />
                Réponses décidées
              </div>
              <div className="text-2xl font-mono font-semibold mt-0.5 text-slate-900">
                {result.counts.validated + result.counts.rejected}/{result.counts.incidents}
              </div>
              <div className="text-slate-500">
                {result.counts.validated} validée(s) · {result.counts.rejected} rejetée(s)
              </div>
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-lg">
            <div className="px-4 py-3 border-b border-slate-200">
              <h2 className="text-sm font-semibold text-slate-900">Incidents et réponses proposées</h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[11px]">
                <thead className="text-slate-500 border-b border-slate-200">
                  <tr>
                    <th className="py-2 px-3 font-medium">Gravité</th>
                    <th className="py-2 pr-3 font-medium">Incident</th>
                    <th className="py-2 pr-3 font-medium">Période</th>
                    <th className="py-2 pr-3 font-medium">Réponse</th>
                    <th className="py-2 pr-3 font-medium">Décision</th>
                  </tr>
                </thead>
                <tbody>
                  {result.incidents.length === 0 && (
                    <tr>
                      <td colSpan={5} className="py-6 text-center text-slate-500">
                        Aucun incident de sécurité détecté.
                      </td>
                    </tr>
                  )}
                  {result.incidents.map((inc) => {
                    const open = expanded === inc.id;
                    return (
                      <Fragment key={inc.id}>
                        <tr
                          onClick={() => setExpanded(open ? null : inc.id)}
                          aria-expanded={open}
                          className="border-b border-slate-100 hover:bg-slate-50 cursor-pointer align-top"
                        >
                          <td className="py-2 px-3 whitespace-nowrap">
                            <span className={`inline-block px-1.5 py-0.5 rounded font-semibold ${SEVERITY_STYLE[inc.severity]}`}>
                              {inc.severity}
                            </span>
                            <div className="text-slate-500 mt-0.5">confiance {inc.confidence}</div>
                          </td>
                          <td className="py-2 pr-3 max-w-[340px]">
                            <div className="font-medium text-slate-900">{inc.title}</div>
                            <div className="text-slate-600">{inc.evidence[0]}</div>
                          </td>
                          <td className="py-2 pr-3 whitespace-nowrap font-mono text-slate-600">
                            {when(inc.first_seen)}
                            {inc.last_seen !== inc.first_seen && <div>→ {when(inc.last_seen)}</div>}
                            <div className="font-sans text-slate-500">{inc.event_count} élément(s)</div>
                          </td>
                          <td className="py-2 pr-3 max-w-[340px]">
                            <span className={`inline-block px-1.5 py-0.5 rounded border font-semibold ${LEVEL_STYLE[inc.response.level]}`}>
                              Niveau {inc.response.level} · {inc.response.label}
                            </span>
                            <div className="text-slate-700 mt-0.5">{inc.response.actions[0]}</div>
                          </td>
                          <td className="py-2 pr-3 whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                            {inc.decision ? (
                              <div className="space-y-0.5">
                                <span
                                  className={`inline-flex items-center gap-1 font-semibold ${
                                    inc.decision.status === 'validée' ? 'text-emerald-700' : 'text-slate-500'
                                  }`}
                                >
                                  {inc.decision.status === 'validée' ? (
                                    <Check className="w-3.5 h-3.5" aria-hidden />
                                  ) : (
                                    <X className="w-3.5 h-3.5" aria-hidden />
                                  )}
                                  {inc.decision.status === 'validée' ? 'Validée' : 'Rejetée'}
                                </span>
                                <div>
                                  <button
                                    type="button"
                                    disabled={pending === inc.id}
                                    onClick={() => decide(inc, null)}
                                    className="text-blue-700 hover:underline cursor-pointer disabled:opacity-50"
                                  >
                                    Annuler
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <div className="flex gap-1.5">
                                <button
                                  type="button"
                                  disabled={pending === inc.id}
                                  onClick={() => decide(inc, 'validée')}
                                  className="px-2 py-1 rounded-md border border-emerald-600 text-emerald-700 hover:bg-emerald-50 cursor-pointer disabled:opacity-50"
                                >
                                  Valider
                                </button>
                                <button
                                  type="button"
                                  disabled={pending === inc.id}
                                  onClick={() => decide(inc, 'rejetée')}
                                  className="px-2 py-1 rounded-md border border-slate-300 text-slate-600 hover:bg-slate-50 cursor-pointer disabled:opacity-50"
                                >
                                  Rejeter
                                </button>
                              </div>
                            )}
                          </td>
                        </tr>
                        {open && (
                          <tr className="bg-slate-50 border-b border-slate-200">
                            <td colSpan={5} className="px-4 py-3">
                              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                                <div className="space-y-1.5">
                                  <div className="font-semibold text-slate-900">Preuves</div>
                                  <ul className="list-disc list-inside text-slate-700 space-y-0.5">
                                    {inc.evidence.map((e) => (
                                      <li key={e}>{e}</li>
                                    ))}
                                  </ul>
                                  <p className="text-slate-500">Équipement(s) : {inc.nodes.join(', ')}</p>
                                </div>
                                <div className="space-y-1.5">
                                  <div className="font-semibold text-slate-900">
                                    Réponse niveau {inc.response.level} — {inc.response.label}
                                  </div>
                                  <ol className="list-decimal list-inside text-slate-700 space-y-0.5">
                                    {inc.response.actions.map((a) => (
                                      <li key={a}>{a}</li>
                                    ))}
                                  </ol>
                                  <p className="text-slate-500">
                                    Équipe : {inc.response.team} · Effet sur le service : {inc.response.service_impact}
                                  </p>
                                </div>
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-lg">
            <button
              type="button"
              onClick={() => setShowEvents((v) => !v)}
              aria-expanded={showEvents}
              className="w-full px-4 py-3 flex items-center justify-between text-left cursor-pointer hover:bg-slate-50"
            >
              <span className="text-sm font-semibold text-slate-900 inline-flex items-center gap-1.5">
                <ListTree className="w-4 h-4 text-blue-700" aria-hidden />
                Événements de sécurité ({result.counts.events})
              </span>
              <span className="text-slate-500">
                {(Object.keys(KIND_LABEL) as SecurityEventKind[])
                  .filter((k) => result.counts.by_kind[k] > 0)
                  .map((k) => `${KIND_LABEL[k]} ${result.counts.by_kind[k]}`)
                  .join(' · ') || 'aucun'}
              </span>
            </button>
            {showEvents && result.events.length > 0 && (
              <div className="overflow-x-auto border-t border-slate-200 max-h-[420px]">
                <table className="w-full text-left text-[11px]">
                  <thead className="text-slate-500 border-b border-slate-200 bg-white sticky top-0">
                    <tr>
                      <th className="py-2 px-3 font-medium">Date (UTC)</th>
                      <th className="py-2 pr-3 font-medium">Équipement</th>
                      <th className="py-2 pr-3 font-medium">Type</th>
                      <th className="py-2 pr-3 font-medium">Source / compte</th>
                      <th className="py-2 pr-3 font-medium">Message</th>
                      <th className="py-2 pr-3 font-medium">Origine</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.events.map((e, i) => (
                      <tr key={`${e.timestamp}-${i}`} className="border-b border-slate-100 align-top">
                        <td className="py-1.5 px-3 font-mono whitespace-nowrap text-slate-600">{when(e.timestamp)}</td>
                        <td className="py-1.5 pr-3 font-mono text-slate-900">{e.node_id}</td>
                        <td className="py-1.5 pr-3 whitespace-nowrap text-slate-700">
                          {KIND_LABEL[e.kind]}
                          {e.radio_parameter ? ' (radio)' : ''}
                        </td>
                        <td className="py-1.5 pr-3 font-mono text-slate-600">{[e.source_ip, e.user].filter(Boolean).join(' · ') || '—'}</td>
                        <td className="py-1.5 pr-3 text-slate-700 max-w-[420px]">{e.message}</td>
                        <td className="py-1.5 pr-3 text-slate-500 whitespace-nowrap">{e.origin}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-1.5 text-slate-600">
            <div className="font-semibold text-slate-900 inline-flex items-center gap-1.5">
              <Info className="w-3.5 h-3.5" aria-hidden />
              Méthode et limites
            </div>
            <ul className="list-disc list-inside space-y-0.5">
              {result.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
              <li>Les décisions sont enregistrées par le serveur dans un fichier local (data/decisions.json), avec leur historique : elles sont conservées au redémarrage.</li>
            </ul>
          </div>
        </>
      )}
    </div>
  );
}
