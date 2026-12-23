import { Component, inject } from '@angular/core';
import { Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { SessionService } from '@shared/session';

@Component({
  selector: 'app-layout',
  imports: [RouterLink, RouterLinkActive, RouterOutlet],
  templateUrl: './layout.html',
})
export class Layout {
  private readonly session = inject(SessionService);
  private readonly router = inject(Router);
  readonly user = this.session.user;
  readonly links = [
    { path: '/repairs', label: 'Reparaciones' },
    { path: '/customers', label: 'Clientes' },
    { path: '/stats', label: 'Resumen' },
  ];

  leave(): void {
    this.session.signOut().subscribe(() => this.router.navigateByUrl('/login'));
  }
}
