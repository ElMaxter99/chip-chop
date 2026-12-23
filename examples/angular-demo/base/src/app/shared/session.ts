import { HttpClient } from '@angular/common/http';
import { inject, Injectable, signal } from '@angular/core';
import { catchError, map, of, tap, type Observable } from 'rxjs';

interface User { name: string }

@Injectable({ providedIn: 'root' })
export class SessionService {
  private readonly http = inject(HttpClient);
  readonly user = signal<User | null>(null);

  /** Whether there is a session, asking the server only the first time. */
  check(): Observable<boolean> {
    if (this.user()) return of(true);
    return this.http.get<User>('/session').pipe(
      tap((user) => this.user.set(user)),
      map(() => true),
      catchError(() => of(false)),
    );
  }

  signIn(credentials: { email: string; password: string }): Observable<User> {
    return this.http.post<User>('/session', credentials).pipe(tap((user) => this.user.set(user)));
  }

  signOut(): Observable<void> {
    return this.http.delete<void>('/session').pipe(tap(() => this.user.set(null)));
  }
}
