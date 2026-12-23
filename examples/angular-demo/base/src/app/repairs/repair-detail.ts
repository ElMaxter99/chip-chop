import { Component, inject, input, type OnInit, signal } from '@angular/core';
import { Router } from '@angular/router';
import { ConfirmDialog } from '@shared/confirm-dialog';
import { type Repair, RepairsService } from './repairs.service';

@Component({
  selector: 'app-repair-detail',
  imports: [ConfirmDialog],
  template: `
    @if (repair(); as current) {
      <article class="card">
        <h1>{{ current.bike }}</h1>
        <p>Cliente: {{ current.customer }}</p>
        <p>{{ current.notes }}</p>
        <p>Estado: {{ current.status === 'done' ? 'Terminada' : 'Pendiente' }}</p>
        @if (current.status === 'pending') {
          <button type="button" (click)="finish(current)">Marcar como terminada</button>
        }
        <button type="button" class="danger" (click)="asking.set(true)">Eliminar</button>
        @if (asking()) {
          <app-confirm-dialog heading="¿Eliminar la reparación?" action="Sí, eliminar" (confirmed)="remove()" (cancelled)="asking.set(false)" />
        }
      </article>
    } @else if (missing()) {
      <p role="alert">Esta reparación no existe</p>
    }
  `,
})
export class RepairDetail implements OnInit {
  private readonly repairs = inject(RepairsService);
  private readonly router = inject(Router);
  readonly repairId = input.required<string>();
  readonly repair = signal<Repair | null>(null);
  readonly missing = signal(false);
  readonly asking = signal(false);

  ngOnInit(): void {
    this.repairs.get(this.repairId()).subscribe({ next: (r) => this.repair.set(r), error: () => this.missing.set(true) });
  }

  finish(repair: Repair): void {
    this.repairs.finish(repair).subscribe((r) => this.repair.set(r));
  }

  remove(): void {
    this.repairs.remove(this.repairId()).subscribe(() => this.router.navigate(['/repairs']));
  }
}
