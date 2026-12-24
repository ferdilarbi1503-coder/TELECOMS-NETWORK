import { useEffect, useState } from 'react';
import { MAX_HORIZON_MIN, MIN_HORIZON_MIN } from '../../shared/horizon';

type Unit = 'min' | 'h';
const split = (minutes: number): { value: string; unit: Unit } =>
  minutes >= 60 && minutes % 30 === 0 ? { value: String(minutes / 60).replace('.', ','), unit: 'h' } : { value: String(minutes), unit: 'min' };

/** One horizon for every prediction of the application, typed freely. */
export function HorizonControl({ minutes, busy, onChange }: { minutes: number; busy: boolean; onChange: (minutes: number) => void }) {
  const [draft, setDraft] = useState(() => split(minutes));
  const [error, setError] = useState(false);
  useEffect(() => {
    setDraft(split(minutes));
    setError(false);
  }, [minutes]);

  const typed = Math.round(Number(draft.value.replace(',', '.')) * (draft.unit === 'h' ? 60 : 1));
  const valid = draft.value.trim() !== '' && Number.isFinite(typed) && typed >= MIN_HORIZON_MIN && typed <= MAX_HORIZON_MIN;

  return (
    <form
      className="flex items-center gap-1.5 text-xs font-normal text-slate-700 py-1"
      onSubmit={(e) => {
        e.preventDefault();
        setError(!valid);
        if (valid && typed !== minutes) onChange(typed);
      }}
    >
      <label htmlFor="horizon-value" className="whitespace-nowrap font-medium">Prédire à</label>
      <input
        id="horizon-value"
        type="text"
        inputMode="decimal"
        value={draft.value}
        disabled={busy}
        aria-invalid={error}
        aria-describedby="horizon-hint"
        onChange={(e) => setDraft({ ...draft, value: e.target.value })}
        className={`w-16 px-2 py-1 font-mono text-right bg-white border rounded-md ${error ? 'border-red-500' : 'border-slate-300'}`}
      />
      <select
        aria-label="Unité"
        value={draft.unit}
        disabled={busy}
        onChange={(e) => setDraft({ ...draft, unit: e.target.value as Unit })}
        className="px-1.5 py-1 bg-white border border-slate-300 rounded-md"
      >
        <option value="min">min</option>
        <option value="h">h</option>
      </select>
      <button
        type="submit"
        disabled={busy || (valid && typed === minutes)}
        className="px-3 py-1 font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 disabled:opacity-40 cursor-pointer disabled:cursor-default"
      >
        {busy ? 'Calcul…' : 'Prédire'}
      </button>
      <span id="horizon-hint" className={`whitespace-nowrap ${error ? 'text-red-700' : 'text-slate-500'}`}>de 1 min à 24 h</span>
    </form>
  );
}
