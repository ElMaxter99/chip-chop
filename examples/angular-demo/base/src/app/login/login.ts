import { Component, inject, signal } from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { Router } from '@angular/router';
import { SessionService } from '@shared/session';

@Component({
  selector: 'app-login',
  imports: [ReactiveFormsModule],
  template: `
    <form class="card" [formGroup]="form" (ngSubmit)="submit()">
      <h1>Entrar</h1>
      <label>Correo <input id="email" type="email" formControlName="email" /></label>
      <label>Contraseña <input id="password" type="password" formControlName="password" /></label>
      @if (failed()) {
        <p role="alert">No hemos podido entrar</p>
      }
      <button type="submit" [disabled]="form.invalid">Entrar</button>
    </form>
  `,
})
export class Login {
  private readonly session = inject(SessionService);
  private readonly router = inject(Router);
  readonly failed = signal(false);
  readonly form = inject(FormBuilder).nonNullable.group({
    email: ['', [Validators.required, Validators.email]],
    password: ['', Validators.required],
  });

  submit(): void {
    this.session.signIn(this.form.getRawValue()).subscribe({
      next: () => this.router.navigate(['/repairs']),
      error: () => this.failed.set(true),
    });
  }
}
