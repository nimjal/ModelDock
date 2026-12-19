/**
 * One labelled text input, for the forms that describe a connection.
 *
 * The connections panel and the script editor ask for the same things — a
 * name, a base URL, the name of a key variable — and each had its own copy of
 * this, a few lines apart from the other. A form field that drifts between two
 * screens asking the same question is how one of them ends up looking like a
 * different app.
 *
 * `hint` and `spellCheck` are passed through only when given, so a caller that
 * omits them gets exactly the markup it had before this was shared.
 *
 * `Welcome.tsx` keeps its own copy: the first-run form is spaced more loosely,
 * and a prop that exists only to swap one margin class would cost more than
 * the duplication it removed.
 */

export function Field({
  label,
  value,
  onChange,
  placeholder,
  mono,
  hint,
  spellCheck,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  mono?: boolean;
  hint?: string;
  spellCheck?: boolean;
}) {
  return (
    <label className="mb-2.5 block">
      <span
        className="block text-[0.6875rem] font-medium uppercase tracking-wider"
        style={{ color: "var(--ink-3)" }}
      >
        {label}
      </span>
      <input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        spellCheck={spellCheck}
        className="mt-1 w-full rounded-[var(--radius-sm)] border px-2.5 py-1.5 text-[0.8125rem] outline-none placeholder:text-[var(--ink-3)]"
        style={{
          borderColor: "var(--line)",
          background: "var(--paper)",
          fontFamily: mono ? "var(--font-mono)" : undefined,
        }}
      />
      {hint && (
        <span className="mt-1 block text-[0.6875rem]" style={{ color: "var(--ink-3)" }}>
          {hint}
        </span>
      )}
    </label>
  );
}
