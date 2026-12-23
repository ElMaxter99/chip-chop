import type { Routes } from '@angular/router';
import { Layout } from './layout/layout';
import { Login } from './login/login';
import { NotFound } from './not-found';
import { sessionGuard } from './shared/session.guard';

export const routes: Routes = [
  { path: 'login', component: Login, title: 'Entrar' },
  {
    path: '',
    component: Layout,
    canActivate: [sessionGuard],
    children: [
      { path: '', pathMatch: 'full', redirectTo: 'repairs' },
      { path: 'repairs', loadChildren: () => import('./repairs/repairs.routes').then((m) => m.REPAIRS_ROUTES) },
      { path: 'customers', loadComponent: () => import('./customers/customers').then((m) => m.Customers), title: 'Clientes' },
      { path: 'stats', loadComponent: () => import('./stats/stats'), title: 'Resumen' },
    ],
  },
  { path: '**', component: NotFound },
];
