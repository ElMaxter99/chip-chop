import { HttpClient } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import type { Observable } from 'rxjs';

export interface Repair {
  id: string;
  bike: string;
  customer: string;
  status: 'pending' | 'done';
  notes: string;
}

@Injectable({ providedIn: 'root' })
export class RepairsService {
  private readonly http = inject(HttpClient);
  private readonly url = '/repairs';

  list(): Observable<Repair[]> {
    return this.http.get<Repair[]>(this.url);
  }

  get(id: string): Observable<Repair> {
    return this.http.get<Repair>(`${this.url}/${id}`);
  }

  create(repair: Pick<Repair, 'bike' | 'customer'>): Observable<Repair> {
    return this.http.post<Repair>(this.url, repair);
  }

  finish(repair: Repair): Observable<Repair> {
    return this.http.put<Repair>(`${this.url}/${repair.id}`, { ...repair, status: 'done' });
  }

  remove(id: string): Observable<void> {
    return this.http.delete<void>(`${this.url}/${id}`);
  }
}
