export function ShareSwitch({
  checked,
  disabled = false,
  onChange,
  label = "Share with agent",
}: {
  checked: boolean;
  disabled?: boolean;
  onChange: (value: boolean) => void;
  label?: string;
}) {
  return (
    <label className={`share-switch${checked ? " is-on" : ""}${disabled ? " is-disabled" : ""}`} title={label}>
      <span className="share-switch-label">{label}</span>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        aria-label={label}
      />
      <span className="share-switch-track" aria-hidden="true">
        <span className="share-switch-thumb" />
      </span>
    </label>
  );
}
