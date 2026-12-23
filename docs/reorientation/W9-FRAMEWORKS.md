# W9 · Angular y React

`AngularAdapter` y `ReactAdapter` implementan el mismo `FrameworkAdapter` que AngularJS (W1). Leen un commit a través de `SourceTree`, sin ejecutar nada, sin red y sin IA. El resto del motor (ejecución, demo, exploración, comparación) es el mismo para los tres. Los contratos guardados no cambian; `SourceTree` tiene un método opcional más, `submodules()`.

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
| Rutas | React Router 1 a 8: JSX, objetos, tablas de rutas (`IndexRoute`, `getComponent`, `childRoutes`), `lazy`, rutas anidadas y descendientes, `basename`, `HashRouter`, rutas privadas | `provideRouter`, `RouterModule`, `loadComponent`, `loadChildren` (también como texto), redirecciones, `useHash` |
| Peticiones | `fetch`, `axios`, `ky`, `superagent`, `got`, `wretch`, `ofetch`, RTK Query y las funciones propias que los envuelven | `HttpClient`, `httpResource`, interceptores que cambian la URL y los clientes de React |
| Acciones | Manejadores JSX (funciones, clases y `React.createClass`), formularios, `Link` y `navigate`, `connect` de Redux | Eventos de la plantilla, `@Output`, `routerLink`, `Router`, diálogos y efectos de NgRx |
| Arranque | Vite, Create React App, webpack, Rspack, Rsbuild, Parcel o un servidor conocido | `angular.json`, `.angular-cli.json` (Angular CLI 1) y `project.json` de Nx |

La receta se devuelve solo si no hay duda. Si no, es `null` y decide la persona.

Cada revisión se sirve desde la raíz. Si la app se publica en una subcarpeta (`base` de Vite, `<base href>` de Angular), la receta la compila con `/`.

## Versiones comprobadas

Una app pequeña por versión (lista, detalle y una página en diferido, con una fuente en línea en las de Angular), **instalada, compilada y explorada con la receta detectada**: todas las rutas verificadas y ninguna acción fallida.

| | Versiones |
|---|---|
| Angular | 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21 y 22 (la 3 no existió). Con renderizado en servidor: 17, 19 y 22 |
| React | 0.14, 15, 16, 17, 18 y 19 |
| React Router | 1, 2, 3, 4, 5, 6, 7 y 8, y sin router |
| Compilación de React | Create React App 1 a 5, Vite 2, 5, 7 y 8, webpack 1, 4 y 5, Rspack y Parcel 2 |

Rsbuild, Nx y React 0.13 o anterior se reconocen, pero no se han ejecutado.

Lo que hace falta para que una versión antigua o un build moderno arranque sin que nadie escriba una receta:

| Problema | Qué se hace |
|---|---|
| Sin lockfile, npm se para en dependencias que ya no encajan | `npm install \|\| npm install --legacy-peer-deps`. Con un lockfile de npm 6 o anterior, `npm ci --legacy-peer-deps` |
| `node-sass` y Angular CLI 1 no funcionan con el Node de hoy | La receta pide el último Node que admiten, o el que diga `.nvmrc`, `.node-version` o `engines`. Si no está en el equipo, se descarga (ver [RUNTIME.md](RUNTIME.md)) |
| webpack 4 y 5.0 a 5.60 usan un cifrado que Node 17 desactivó | Se activa solo para los comandos de esa app |
| Angular copia las fuentes en línea al compilar, sin red | Una configuración `chipchop` con `fonts: false`, en la copia que se compila |
| Angular con servidor deja la página con otro nombre | `--ssr=false --prerender=false`, y sin `outputMode` en la copia |
| Bun, y submódulos de Git que la app usa | `bun install`; cada submódulo se trae en el commit exacto. Solo direcciones `https` |
| `homepage` de Create React App, `base` de Vite, `publicPath` de webpack | Se compila para la raíz |

## Cambios fuera de los adaptadores

- **Explorador (1.2.0).** El nombre de un botón o enlace es el que anuncia el navegador, así que se pulsan los que juntan imagen, icono y texto. Las marcas que cada versión de React o Angular deja en la página (`data-reactroot`, los ids de `useId`, `ng-reflect-*`) no cuentan como cambio. Una página con un error de JavaScript sin controlar se captura y se avisa (`page-error`).
- **Explorador (1.1.0).** Angular y React no dejan en la página nada parecido a `ng-click`. Una acción sin selector propio se reconoce por su papel y su nombre, y si varias comparten nombre y una borra datos, todas se tratan como si borraran. También espera a que React enseñe una página cargada en diferido, y no cuenta como cambio los números que Angular pone a los estilos de cada componente.
- **Caché de builds (`runtime/build-cache.ts`).** De una app estática se guarda solo la carpeta servida. Copiar los paquetes instalados de Angular (277 MB, 16 000 archivos) no servía para nada.
- **`pipeline-v2.ts`.** Una receta escrita a mano responde con la página a todas las direcciones, y un archivo de `public/` o `src/assets/` que la app pide no necesita respuesta simulada.

## Qué no se lee

- **Next.js, Remix, Gatsby, Astro, Expo y React Router en modo framework**: deciden sus rutas por carpetas y dibujan en un servidor. No se detectan como React.
- **React Router 0.x** (React 0.13 y anteriores): la app aparece como una sola página.
- **Otros routers de React** (TanStack Router, wouter): la app aparece como una sola página.
- Rutas que crea una librería: `<Resource>` de react-admin o las pantallas de acceso de Nebular.
- Peticiones de `@ngrx/data`, GraphQL y WebSocket.
- La forma de las respuestas que declaran los tipos de TypeScript. Una llamada sin fixture ni OpenAPI queda como incógnita, igual que en AngularJS.
- Una app muy grande agota el límite de trabajo de un análisis. Se avisa con `analysis-limit` y a algunas acciones puede faltarles el destino.

El adaptador `generic` del plan no se ha hecho.

## Pruebas

- `react-adapter.test.ts` y `angular-adapter.test.ts`: `adapterConformance` sobre las dos ramas de cada demo, con las rutas y las llamadas escritas a mano, y los patrones encontrados en apps públicas.
- `qa/versions.e2e.ts`: Angular 5 (Angular CLI 1, `node-sass` y Node 14 descargado) y React 0.14 (webpack 1, React Router 3, `createClass`), instalados, compilados y explorados sin receta. El resto de la tabla se comprobó a mano.
- `qa/react.e2e.ts` y `qa/angular.e2e.ts`: instalan y compilan cada demo desde un repositorio Git, capturan sus dos ramas en Chromium, las comparan y borran una reparación en la demo. Necesitan el registro de npm; sin él se omiten en local y fallan en el CI.

Además se analizaron nueve apps públicas de cada framework (Angular RealWorld, ngx-admin, Angular Spotify, bulletproof-react, Cypress Real World App, Excalidraw, Outline…). De esas solo se leyó el código. Se instalaron, compilaron y exploraron dos apps públicas, una de cada framework (Conduit, de RealWorld), en varios commits de cada una: sin acciones fallidas, y la comparación de React solo señala las dos páginas que cambian.
