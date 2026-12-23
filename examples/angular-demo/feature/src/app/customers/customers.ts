import { AsyncPipe } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { Component, inject } from '@angular/core';

interface Customer { id: string; name: string }

@Component({
  selector: 'app-customers',
  imports: [AsyncPipe],
  template: `
    <section>
      <h1>Clientes</h1>
      <ul class="list">
        @for (customer of customers$ | async; track customer.id) {
          <li>{{ customer.name }}</li>
        }
      </ul>
    </section>
  `,
})
export class Customers {
  readonly customers$ = inject(HttpClient).get<Customer[]>('/customers');
}
