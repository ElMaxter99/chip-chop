import { httpResource } from '@angular/common/http';
import { Component } from '@angular/core';

interface Totals { pending: number; done: number }

@Component({
  selector: 'app-stats',
  template: `
    <section>
      <h1>Resumen</h1>
      <dl class="card">
        <dt>Pendientes</dt>
        <dd>{{ totals.value()?.pending ?? '…' }}</dd>
        <dt>Terminadas</dt>
        <dd>{{ totals.value()?.done ?? '…' }}</dd>
      </dl>
    </section>
  `,
})
export default class Stats {
  readonly totals = httpResource<Totals>(() => '/stats');
}
