# W9 · Angular y React

`AngularAdapter` y `ReactAdapter` implementan el mismo `FrameworkAdapter` que AngularJS (W1). Leen un commit a través de `SourceTree`, sin ejecutar nada, sin red y sin IA. El resto del motor (ejecución, demo, exploración, comparación) es el mismo para los tres. Los contratos no cambian.

El registro los prueba en este orden: AngularJS, Angular, React. Una app a medio migrar de AngularJS a Angular se detecta como AngularJS.

## Cómo funciona

1. **Se cargan los archivos** desde el que arranca la app, siguiendo sus `import` (también los diferidos), los alias de `tsconfig` y del empaquetador, y `fileReplacements` en Angular.
2. **Se siguen los valores sin ejecutar el código.** Un intérprete abstracto sabe qué es cada constante, función, clase o componente. Lo que solo existe al ejecutar queda como desconocido.
3. **Se dibuja la app**: rutas, componentes de cada una, elementos con acción y lo que cada acción provoca (peticiones, navegación, diálogos).

| Carpeta (`packages/core/src/adapters/`) | Contenido |
|---|---|
| `spa/` | Lo común: módulos, valores, efectos de una función, `.env` e inventario |
| `react/` | Detección y receta, React Router, JSX y hooks |
| `angular/` | Detección y receta, Router, plantillas, inyección de dependencias y NgRx |

## Qué se lee

| | React | Angular |
|---|---|---|
| Rutas | React Router 4 a 8: JSX, objetos, `lazy`, rutas anidadas y descendientes, `basename`, `HashRouter`, rutas privadas | `provideRouter`, `RouterModule`, `loadComponent`, `loadChildren` (también como texto), redirecciones, `useHash` |
| Peticiones | `fetch`, `axios`, `ky`, `superagent`, `got`, `wretch`, `ofetch`, RTK Query y las funciones propias que los envuelven | `HttpClient`, `httpResource`, interceptores que cambian la URL y los clientes de React |
| Acciones | Manejadores JSX, formularios, `Link` y `navigate`, `connect` de Redux | Eventos de la plantilla, `@Output`, `routerLink`, `Router`, diálogos y efectos de NgRx |
| Arranque | Vite, Create React App o un servidor conocido | `angular.json` y `project.json` de Nx |

La receta se devuelve solo si no hay duda. Si no, es `null` y decide la persona.

Cada revisión se sirve desde la raíz. Si la app se publica en una subcarpeta (`base` de Vite, `<base href>` de Angular), la receta la compila con `/`.

## Cambios fuera de los adaptadores

- **Explorador (1.1.0).** Angular y React no dejan en la página nada parecido a `ng-click`. Una acción sin selector propio se reconoce por su papel y su nombre, y si varias comparten nombre y una borra datos, todas se tratan como si borraran. También espera a que React enseñe una página cargada en diferido, y no cuenta como cambio los números que Angular pone a los estilos de cada componente.
- **Caché de builds (`runtime/build-cache.ts`).** De una app estática se guarda solo la carpeta servida. Copiar los paquetes instalados de Angular (277 MB, 16 000 archivos) no servía para nada.
- **`pipeline-v2.ts`.** Una receta escrita a mano responde con la página a todas las direcciones, y un archivo de `public/` o `src/assets/` que la app pide no necesita respuesta simulada.

## Qué no se lee

- **Next.js, Remix, Gatsby, Astro, Expo y React Router en modo framework**: deciden sus rutas por carpetas y dibujan en un servidor. No se detectan como React.
- **Otros routers de React** (TanStack Router, wouter): la app aparece como una sola página.
- Rutas que crea una librería: `<Resource>` de react-admin o las pantallas de acceso de Nebular.
- Peticiones de `@ngrx/data`, GraphQL y WebSocket.
- La forma de las respuestas que declaran los tipos de TypeScript. Una llamada sin fixture ni OpenAPI queda como incógnita, igual que en AngularJS.
- Una app muy grande agota el límite de trabajo de un análisis. Se avisa con `analysis-limit` y a algunas acciones puede faltarles el destino.

El adaptador `generic` del plan no se ha hecho.

## Pruebas

- `react-adapter.test.ts` y `angular-adapter.test.ts`: `adapterConformance` sobre las dos ramas de cada demo, con las rutas y las llamadas escritas a mano, y los patrones encontrados en apps públicas.
- `qa/react.e2e.ts` y `qa/angular.e2e.ts`: instalan y compilan cada demo desde un repositorio Git, capturan sus dos ramas en Chromium, las comparan y borran una reparación en la demo. Necesitan el registro de npm; sin él se omiten en local y fallan en el CI.

Además se analizaron nueve apps públicas de cada framework (Angular RealWorld, ngx-admin, Angular Spotify, bulletproof-react, Cypress Real World App, Excalidraw, Outline…). **Solo se leyó su código: no se instalaron ni se ejecutaron.**
