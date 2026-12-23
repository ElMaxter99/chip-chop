import { inject } from '@angular/core';
import { Router, type CanActivateFn } from '@angular/router';
import { map } from 'rxjs';
import { SessionService } from './session';

export const sessionGuard: CanActivateFn = () => {
  const router = inject(Router);
  return inject(SessionService).check().pipe(map((open) => open || router.createUrlTree(['/login'])));
};
