import type { Routes } from '@angular/router';
import { RepairDetail } from './repair-detail';
import { RepairForm } from './repair-form';
import { Repairs } from './repairs';

export const REPAIRS_ROUTES: Routes = [
  { path: '', component: Repairs, title: 'Reparaciones' },
  { path: 'new', component: RepairForm, title: 'Nueva reparación' },
  { path: ':repairId', component: RepairDetail, title: 'Reparación' },
];
