import { Component, computed, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { RepairsService } from './repairs.service';

@Component({
  selector: 'app-repairs',
  imports: [FormsModule, RouterLink],
  templateUrl: './repairs.html',
})
export class Repairs {
  private readonly all = toSignal(inject(RepairsService).list());
  readonly text = signal('');
  readonly found = computed(() => this.all()?.filter((r) => `${r.bike} ${r.customer}`.toLowerCase().includes(this.text().toLowerCase())));
}
