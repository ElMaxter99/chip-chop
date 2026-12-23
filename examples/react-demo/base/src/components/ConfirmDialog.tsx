interface Props { title: string; action: string; onConfirm(): void; onCancel(): void }

export function ConfirmDialog({ title, action, onConfirm, onCancel }: Props) {
  return (
    <div className="backdrop">
      <div role="dialog" aria-modal="true" aria-labelledby="dialog-title" className="dialog">
        <h2 id="dialog-title">{title}</h2>
        <button type="button" onClick={onCancel}>Cancelar</button>
        <button type="button" className="danger" data-testid="confirm" onClick={onConfirm}>{action}</button>
      </div>
    </div>
  );
}
