import type { HttpInterceptorFn } from '@angular/common/http';
import { environment } from '@env';

/** Every request of the app goes to its own API. */
export const apiInterceptor: HttpInterceptorFn = (request, next) => next(request.clone({ url: `${environment.apiUrl}${request.url}` }));
