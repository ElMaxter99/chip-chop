import { Component, input, output } from '@angular/core';

@Component({
  selector: 'app-confirm-dialog',
  template: `
    <div class="backdrop">
      <div role="dialog" aria-modal="true" aria-labelledby="dialog-title" class="dialog">
        <h2 id="dialog-title">{{ heading() }}</h2>
        <button type="button" (click)="cancelled.emit()">Cancelar</button>
        <button type="button" class="danger" data-testid="confirm" (click)="confirmed.emit()">{{ action() }}</button>
      </div>
    </div>
  `,
})
export class ConfirmDialog {
  readonly heading = input.required<string>();
  readonly action = input.required<string>();
  readonly confirmed = output<void>();
  readonly cancelled = output<void>();
}
