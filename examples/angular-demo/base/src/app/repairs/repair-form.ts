import { Component, inject } from '@angular/core';
import { FormsModule, type NgForm } from '@angular/forms';
import { Router } from '@angular/router';
import { RepairsService } from './repairs.service';

@Component({
  selector: 'app-repair-form',
  imports: [FormsModule],
  template: `
    <form class="card" #form="ngForm" (ngSubmit)="save(form)">
      <h1>Nueva reparación</h1>
      <label>Bicicleta <input name="bike" ngModel required /></label>
      <label>Cliente <input name="customer" ngModel required /></label>
      <button type="submit" [disabled]="form.invalid">Guardar</button>
    </form>
  `,
})
export class RepairForm {
  private readonly repairs = inject(RepairsService);
  private readonly router = inject(Router);

  save(form: NgForm): void {
    this.repairs.create(form.value).subscribe((repair) => this.router.navigate(['/repairs', repair.id]));
  }
}
