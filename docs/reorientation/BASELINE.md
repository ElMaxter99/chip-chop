# Reconducción · baseline y medición

Qué se ha medido de verdad, qué no y cómo medirlo. Regla: **ningún número sin medir**. Los formatos son los del contrato `RunMetrics` (`packages/schemas/contracts/v1/run-metrics.schema.json`), donde cada valor es `measured`, `not-reported` o `not-measured`.

## 1. Medido en W0

Análisis estático legacy (`scanApp`, sin IA) sobre los ejemplos del repositorio, 5 repeticiones, Linux, Node 22, ChipChop 0.4.19. Datos completos: [baseline/legacy-static-scan.json](baseline/legacy-static-scan.json). Se regenera con:

```bash
npm run build
npm run baseline:legacy -- --repeat 5 --out docs/reorientation/baseline/legacy-static-scan.json \
  examples/angularjs-demo/base examples/angularjs-demo/feature examples/angular-demo examples/react-demo examples/static-demo
```

| Proyecto | Rutas | Endpoints (sin resolver) | Pendientes para la IA | Tiempo por análisis |
|---|---|---|---|---|
| `examples/angularjs-demo/base` | 3 | 3 (0) | 0 | 0–3 ms |
| `examples/angularjs-demo/feature` | 3 | 5 (0) | 0 | 0–1 ms |
| `examples/angular-demo` | 0 | 0 | 1 | 0 ms |
| `examples/react-demo` | 0 | 0 | 1 | 0–1 ms |
| `examples/static-demo` | 0 | 0 | 3 | 0–2 ms |

Lectura: en proyectos pequeños el análisis estático cuesta milisegundos; lo caro del flujo actual no está ahí. El escáner por expresiones regulares no encuentra rutas en los ejemplos de Angular y React, y lo deja como pendiente para la IA. Es el hueco que cubren W1 (AngularJS por AST) y W9.

## 2. Medido en W8

Linux x86_64, 4 CPU, Node 22, Chromium 158 sin ventana, ChipChop 0.4.19, 5 repeticiones, 21 de diciembre de 2026. Mediana y, entre paréntesis, mínimo–máximo, en milisegundos. No se llamó a ninguna IA.

### 2.1 Comparación legacy completa, por fases

`examples/angularjs-demo`: dos ramas, 2 tamaños de pantalla. Datos: [baseline/legacy-compare-angularjs-demo.json](baseline/legacy-compare-angularjs-demo.json).

| Fase | `develop` → `restyle` (12 + 12 capturas) | `develop` → `feature` (12 + 16 capturas) |
|---|---|---|
| Checkout (por rama) | 25 (23–32) | 27,5 (22–39) |
| Build (por rama) | 52 (37–61) | 54 (45–95) |
| Arranque (por rama) | 424 (417–426) | 426 (424–430) |
| Captura (por rama) | 20 936 (20 803–21 223) | 24 694,5 (20 938–28 438) |
| Comparación e informe | 1170 (983–1689) | 995 (892–1106) |
| **Total de la comparación** | **44 026 (43 597–44 716)** | **51 447 (51 264–51 513)** |

La captura ocupa alrededor del 95 % del tiempo sin IA. En `feature` la mediana por rama mezcla dos catálogos distintos (12 y 16 capturas), de ahí su rango. La instalación de dependencias no se midió (ya estaban en disco) y así consta en cada registro.

### 2.2 Flujo v2 sobre los dobles de prueba

`examples/fixtures/qa-agenda`, revisión `base`, escenario `default`, 1 tamaño de pantalla. Datos: [baseline/v2-harness-qa-agenda.json](baseline/v2-harness-qa-agenda.json).

| Ejecución | Total | Exploración | Rutas verificadas | Estados verificados | Llamadas a IA |
|---|---|---|---|---|---|
| Completa | 8145 (8063–8349) | 8069 (7997–8244) | 7 de 7 | 9 de 9 | 0 |
| Repetida con el snapshot ya guardado | 0 (0–0) | no se ejecuta | — | — | 0 |

**No es la velocidad del producto.** El runtime, los mocks, el explorador y el almacén son los dobles de W8 (`packages/core/src/qa`), que reproducen flujos ya grabados, y el almacén está en memoria. Tampoco se puede comparar con 2.1: es otra app, con otro número de capturas. Sirve para comprobar que la medición funciona de extremo a extremo y para repetirla, sin cambios, con los módulos reales. El arranque del navegador que averigua su versión queda fuera de las fases.

### 2.3 Motor v2 completo, con los módulos reales

La misma app, revisión, escenario y tamaño de pantalla, a través de `pipeline-v2.ts`: analizador W1, runtime W2, mocks W3, explorador W4 y almacén y comparador W5. Sin dobles y **sin flujos grabados**: el explorador encuentra las vistas solo. Misma máquina que 2.1, 5 repeticiones, 22 de diciembre de 2026; cada una usa un repositorio nuevo. Datos: [baseline/v2-pipeline-qa-agenda.json](baseline/v2-pipeline-qa-agenda.json).

| Paso | Total | De ello, exploración |
|---|---|---|
| Preparar y analizar el commit | 239 (218–401) | — |
| Primera captura, con checkout y build | 12 577 (12 382–13 068) | 12 347 (12 168–12 807) |
| Otra captura, con el build reutilizado | 12 486 (12 265–12 650) | 12 352 (12 133–12 498) |
| Repetir un commit ya capturado | 0 (0–0) | no se ejecuta |
| Comparar `main` con `css`, ya capturados | 609 (489–714) | — |

En las diez capturas: 7 de 7 rutas y 9 de 9 estados verificados, y 0 llamadas a IA. Explorar ocupa casi todo el tiempo; el build de esta app es mínimo (54 ms), así que aquí reutilizarlo apenas se nota. **No se puede restar de 2.1 ni de 2.2:** 2.1 es otra app y 2.2 reproduce flujos grabados. Tampoco predice el tiempo de una app real.

### 2.4 Cómo repetirlo

```bash
npm install && npm install --prefix examples/angularjs-demo && npx playwright install chromium
npm run build
npm run benchmark -- fixture --repeat 5 --out salida.json          # unos 45 s
npm run benchmark -- pipeline --repeat 5 --out salida.json         # unos 4 min
npm run benchmark -- legacy-demo --repeat 5 --out salida.json      # unos 8 min
npm run benchmark -- summary salida.json
npm run benchmark -- diff antes.json despues.json
```

`diff` se niega a comparar si cambian el proyecto, el sistema o la versión mayor de Node, o si hay menos de 3 ejecuciones correctas en algún lado. Empareja por proyecto y comando.

### 2.5 Con la app real, en local

```bash
npm run benchmark -- project --app /ruta/a/la/app --base main --head mi-rama --install --out privado.json
npm run benchmark -- ai-usage --app /ruta/a/la/app --out privado-ia.json
```

El primero mide checkout, instalación, build, arranque, captura y comparación legacy; ejecuta los comandos del proyecto y necesita que ya tenga `.chipchop/`. El segundo lee lo que las etapas de IA ya gastaron según `.chipchop/ai-usage.jsonl`, sin lanzar ninguna. Los archivos de salida no llevan rutas, ramas, commits ni nombres del proyecto, salvo el texto que se pase en `--label`. Los mensajes del build salen por la terminal y no se guardan.

## 3. No medido todavía (y por qué)

| Métrica | Estado | Quién y cómo |
|---|---|---|
| Tiempo, llamadas, tokens y coste de las etapas de IA legacy (discover, flows, mocks, repair) | `not-measured` | W8, en local con la app real del propietario: `npm run benchmark -- ai-usage` (§2.5). Aquí no hay CLI de IA autenticado. |
| Instalación de dependencias | `not-measured` | W8, con `project --install`: depende de la red y del proyecto. |
| Cobertura de vistas en la app AngularJS real | `not-measured` | W8, en local. No se sube el código ni capturas sin anonimizar. |
| Coste en dólares de Codex | `not-reported` | El CLI no lo informa; se queda así. |

## 4. Matriz de pruebas (W8)

Todas estas pruebas son e2e del CI:

- `v2Acceptance` (`packages/core/src/qa/acceptance.ts`) recibe los puertos v1. Se ejecuta con los dobles (`v2-acceptance.e2e.ts`) y con los módulos reales: runtime W2, mocks W3, explorador W4 y almacén y comparador W5 (`integrated-acceptance.e2e.ts`). Usa el inventario escrito a mano y los flujos grabados.
- `pipeline.e2e.ts` ejecuta la composición del producto (`pipeline-v2.ts`) con todo real, incluido el analizador de W1, sin dobles ni flujos.
- `command-serve.e2e.ts` sirve la app con el comando del proyecto. `w1-conformance.test.ts` compara el adaptador de W1 con la verdad del fixture.
- `angular.e2e.ts` y `react.e2e.ts` (W9) instalan, compilan, capturan, comparan y abren en demo `examples/angular-demo` y `examples/react-demo` con todo real.
- `w3-w6.e2e.ts` prueba W3 y W6 juntos con un proveedor de IA simulado (`FakeResolver`): cuenta llamadas, pero **no mide calidad, tokens ni ahorro**. También comprueba que `createTask` (W6) acepta las incógnitas de W1 y las de W3 con el código que localiza el `AngularJsAdapter` real (`callSites`), y que una API externa bloqueada no gasta IA.

| Caso del plan | Con los dobles | Con los módulos reales |
|---|---|---|
| Rutas anidadas, parámetros y carga diferida | Sí | Sí, también sin flujos (`pipeline.e2e.ts`) |
| Análisis estático de las 7 revisiones | Casos listos (`qaAdapterCases`) | Sí con W1 |
| Login correcto, rechazado y sin sesión | Sí | Sí |
| CRUD, reset y sesiones aisladas | Sí | CRUD, sí; reset y aislamiento, solo en sus pruebas |
| Modal y pestaña | Sí | Sí, también sin flujos |
| Respuesta vacía y error 500 | Sí | Sí |
| Mock que falta: bloqueado, nunca retirado | Sí | Sí |
| Cambio de CSS: mismos estados, solo cambian píxeles | Sí, comparando los PNG | Sí (`visual-only`), también con el pipeline |
| Ruta añadida y ruta retirada | Sí | Sí, también con el pipeline |
| Cambio de navegación | Sí, comparando transiciones | Sí (`transitions.changed`) |
| Build fallido | Sí | Sí, también con el pipeline |
| Cancelar durante el build y durante la exploración | Sí | Sí |
| Acciones que guardan o borran sin permiso: no se ejecutan y se avisa | — | Sí (`pipeline.e2e.ts`) |
| Sin tráfico fuera del navegador (servidor testigo) | Sí | Sí con W3 |
| Archivos de la app sin mock; una ruta del backend que lo parece, bloqueada | Sí | Sí con W3 |
| App servida por su propio comando: solo pasan las plantillas que W1 encuentra y W2 confirma; nada llega a su backend | — | Sí con W1, W2, W3, W4 y W5 (`command-serve.e2e.ts`) |
| Endpoint sin fixture: bloqueado, 0 IA; resolución pedida, validada, revisada y aplicada; reset, repetición y caché | — | Sí con W3 y W6 en el CI (IA simulada), con el código localizado por W1 |
| Cero IA (CLI de IA sustituidos por testigos) | Sí | Sí, también con el pipeline |
| Estado retirado en el motor legacy | — | Sí (`legacy-regression.e2e.ts`) |
| App AngularJS real del propietario | — | Pendiente: solo en local |

## 5. Cómo se registra a partir de ahora

- Cada ejecución (legacy o v2) añade una línea `RunMetrics` a `.chipchop/metrics/runs.jsonl` (`appendRunMetrics`).
- Las fases reutilizadas (build, inventario, snapshot, resolución en caché) llevan `reused: true`.
- Las comparaciones de ahorro solo se publican con dos mediciones del mismo proyecto y entorno (antes y después).
