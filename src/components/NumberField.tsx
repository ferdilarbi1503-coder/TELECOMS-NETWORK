import { useState } from 'react';

/**
 * Number input that keeps what is being typed (empty, « - », « 0. ») and only then gives a number.
 * Limits apply when leaving the field; an unreadable entry goes back to the last value.
 */
export function NumberField({
  label,
  value,
  onChange,
  min,
  max,
  step,
  className,
}: {
  label: string;
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  className: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const clamp = (n: number) => Math.min(max ?? Infinity, Math.max(min ?? -Infinity, n));
  const read = (text: string) => (text.trim() === '' || !Number.isFinite(Number(text)) ? null : clamp(Number(text)));

  return (
    <label className="space-y-1">
      <span className="text-slate-600 block">{label}</span>
      <input
        type="number"
        step={step}
        min={min}
        max={max}
        value={draft ?? value}
        onChange={(e) => {
          setDraft(e.target.value);
          const n = read(e.target.value);
          if (n !== null) onChange(n);
        }}
        onBlur={() => setDraft(null)}
        className={className}
      />
    </label>
  );
}
