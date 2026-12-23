# FR — Reconducción de ChipChop: demo real, documentación verificable y comparación por commit

**Estado:** propuesta de arquitectura y plan de ejecución; no implementación todavía.  
**Seguimiento:** [FR #12](https://github.com/ElMaxter99/chip-chop/issues/12).  
**Referencia de partida:** `main`, release 0.4.19, commit `83fd5591dba6fe86602b955335846d19e4d3157b`.  
**Primer framework objetivo:** AngularJS (incluido un proyecto real del propietario); Angular, React y otros después de validar el núcleo.

## 1. Objetivo de producto y alcance

ChipChop importa una aplicación frontend original, selecciona una revisión de Git, la compila/ejecuta en aislamiento y permite utilizar una demo con servicios simulados, sin backend real. A partir de evidencia estática y de ejecución genera un catálogo de vistas/componentes, escenarios, capturas y flujos. Compara dos revisiones de Git e informa de diferencias visuales, estructurales, de navegación y de comportamiento observado.

**Decisiones vinculantes:**
- El código y la aplicación ejecutada son fuentes de verdad; la IA es un resolvedor opcional de incógnitas concretas, no un prerrequisito.
- Ejecutar la aplicación original, sin recrear su interfaz ni sustituir sus botones. Las acciones conservan su lógica; se simulan las dependencias externas.
- Un snapshot por commit/escenario y condiciones de captura comparables, no un catálogo inventado compartido.
- Preferir resultados parciales con trazabilidad a "todo cubierto" sin evidencia. No prometer exploración exhaustiva.
- Cero IA para importación, análisis estático, arranque, captura, comparación y regresión CSS cuando los fixtures necesarios existen.
- Evitar contactos con producción y datos personales, incluso en proyectos de prueba.
- Mantener CLI, motor y escritorio actuales; transición incremental, no reescritura.
- La comparación es una capacidad independiente de la documentación y de la demo, pero consume sus mismos artefactos.

No es objetivo del MVP: generar una segunda aplicación, sustituir tests funcionales completos, resolver arbitrariamente cualquier framework o backend, explorar infinitas combinaciones, incorporar nuevos proveedores/modelos, ni convertir el producto en un orquestador de agentes. SSR, WebSocket, OAuth real y sistemas externos complejos se marcan no soportados o se resuelven mediante adaptadores explícitos, no con promesas de cobertura.

## 2. Diagnóstico de la base existente

| Evidencia | Consecuencia |
|---|---|
| [ai.ts](../packages/core/src/ai.ts): discover, flows, mocks, repair; invocaciones CLI con acceso al proyecto; hasta 30 turnos (Claude, si admitido) y 15 min por invocación por defecto; presupuesto global comprobado entre etapas | Se relee contexto y puede haber coste antes de un resultado útil; no hay garantía universal de límite |
| [scan.ts](../packages/core/src/scan.ts): regex, generación aditiva y esqueleto de mocks con JSON vacío; el fichero de endpoints se crea solo si no existe | Directorio de datos potencialmente desactualizado y fixtures sin capacidad de renderizado; detección dinámica limitada |
| [workspaces.ts](../packages/core/src/workspaces.ts): runAi previo a ejecutar, extra con refs, catálogo cwd compartido para ambas ramas | El escaneo inicial no es por commit; cambios de inventario se confunden con fallos de captura |
| [compatibility.ts](../packages/core/src/compatibility.ts) exige igualdad de inventario y fixtures | Bloquea comparaciones de catálogos genuinamente diferentes sin distinguir contexto de cambio funcional |
| [capture.ts](../packages/core/src/capture.ts) intercepta red, ejecuta flujos predefinidos y guarda PNG/ARIA/peticiones/consola; dispone de mocks por sesión | Motor reutilizable; falta modo demo interactivo y exploración basada en observación |
| [compare.ts](../packages/core/src/compare.ts) / render.ts | Comparación visual y presentación ya disponibles; deben evolucionar a inventarios propios, estados no verificados y evidencia de acciones |

Reutilizar runner/runtime/static-server, Playwright, image diff, report/render, esquemas, validación, almacenamiento de workspaces, Electron, CI y releases. No descartar el pipeline viejo hasta que su sustituto pase pruebas de regresión. Las métricas reales de coste/latencia se obtendrán en la primera fase: el diagnóstico es de código, no de una ejecución con la app real.

## 3. Flujo objetivo

```mermaid
flowchart TD
    G[Git ref resuelta a SHA] --> A[Adaptador / análisis estático]
    A --> I[Inventario inicial y evidencias]
    G --> R[Build / servidor aislado]
    I --> M[Contrato y fixtures]
    R --> D[Demo original / sesión simulada]
    M --> D
    D --> E[Exploración y captura verificadas]
    E --> U{Incógnitas bloqueantes?}
    U -->|No| S[Snapshot por commit / escenario]
    U -->|Sí| Q[Cola de incógnitas]
    Q --> O[Resolución manual o IA acotada]
    O --> M
    Q --> S
    S --> V[Demo / documentación]
    S --> C[Comparar snapshots]
```

La ruta principal no contiene llamada a IA. La resolución de incógnitas se ejecuta por petición, presupuestada, sin ciclos autónomos ilimitados; un snapshot parcial siempre debe poder consultarse.

## 4. Contratos y datos (gate de arquitectura)

Propuesta de interfaces (nombres y ubicaciones concretas se congelan en W0 antes de paralelizar). Usar TypeScript + JSON Schema versionado, serializable y determinista; sin dependencias cíclicas.

- `ProjectRevision`: repoId, ref informativa, commit SHA inmutable, framework, adapter/version, buildRecipeHash.
- `Evidence`: origen static/runtime/manual/ai, commit, file + rango si está disponible, id de trace/acción si runtime, confianza/estado de verificación. Nunca incluir secretos.
- `AppInventory`: rutas canónicas y parámetros; componentes/controladores/templates; acciones y destinos candidatos; contratos de servicios; relación ruta-componente-servicio; origen y evidencia.
- `FixtureSet`: escenario, seed, reloj fijo, sesión ficticia, contratos y handlers versionados, origen, datos sintéticos, política de reset, claves por método/patrón de ruta/query/body relevante. Reutilización por hash de contrato y fixture, no por nombre de rama.
- `ObservedState`: id estable, route/routeParams, kind (page/modal/tab/drawer/error/empty), variante semántica, scenarioId, evidence, status discovered/verified/blocked/unreachable/unsupported; captura por viewport cuando exista. No usar texto visible o CSS como identificador primario.
- `ObservedTransition`: from/to, acción canónica (rol/nombre/test-id/selector de reserva), precondiciones, resultado observado o fallo, evidencia y reproducibilidad.
- `Unknown`: id, categoría, fragmentos referenciados, bloqueo, severidad, estado, resoluciones intentadas. Dedupe por hash; no reintentar sin nueva evidencia o autorización.
- `RevisionSnapshot`: revision + inventory, escenario y fingerprint de ejecución/fixtures, estados, transiciones, resultados y cobertura, archivos PNG/ARIA/DOM normalizado/peticiones/consola, manifest con versiones y resultado parcial/completo/cancelado. Publicación atómica; no sobreescribir un snapshot válido con uno fallido.
- `ComparisonReport`: pares, nuevos, retirados, renombrados (confirmados o candidatos), no observados, bloqueados, diffs visual/estructura/flujo/comportamiento/servicios y motivos de no comparabilidad. No declarar ausencia si no se ha observado de forma suficiente.

Almacenamiento propuesto (migración no destructiva, W0 decide estructura final): `.chipchop/config.yaml` y fixtures manuales existentes preservados; `.chipchop/cache/`, `.chipchop/snapshots/<commit>/<scenario-hash>/<capture-hash>/` y `.chipchop/reports/` generados, ignorados por Git. Sin tokens, secretos ni datos reales. IDs deterministas y alias explícitos para rutas renombradas; captura hash incorpora browser, SO, viewport, locale, tiempo, seed, config y recipe relevantes. No invalidar por el simple nombre de rama. Cambios globales de CSS/dependencias invalidan los estados afectados (conservador si no hay mapa fiable).

## 5. Workstreams para agentes independientes

Todos los tickets siguientes son unidades de trabajo; no son pasos a ejecutar por una IA durante el uso de ChipChop. Cada uno debe entregar código, tests, documentación breve y resultados reproducibles. Las rutas se indican como responsabilidades, no como imposición de reorganización física.

### W0 — P0 · Contratos, baseline, coordinación (bloquea integración)
**Owner:** arquitectura/integración.  
**Ownership:** types/schemas, ADR, fixtures de contrato, interfaces públicas y test harness compartido.
- [ ] Medir baseline actual: reloj, número invocaciones, tokens/credits/coste informado (desconocido si no reportado), errores y cobertura en AngularJS demo; preparar prueba real local sin subir código/secretos.
- [ ] Congelar contratos de sección 4, estrategia de compatibilidad legacy y rutas de módulos. Acordar APIs y fixtures de contrato para mocks, inventario, snapshots y reportes.
- [ ] Definir política default-deny de red; separar consentimiento de ejecución de build del uso de IA y de cualquier grabación.
- [ ] Definir un flag de activación del nuevo flujo, plan de migración, rollback y versión de esquema.
**DoD:** ADR y contratos aprobados, tests de esquema, baseline guardado y dataset demo reproducible. Nadie modifica contratos sin coordinación.

### W1 — P0 · Análisis estático y adaptador AngularJS
**Depende:** W0. **Ownership:** adapters/angularjs + scanner/fixtures/tests nuevos.
- [ ] Extraer detección fuera de runAi y exponer API pura por worktree/SHA; detectar framework, receta, versión Node, gestor de paquetes.
- [ ] Parsear JS/TS y HTML con AST/parser, no con regex como mecanismo principal. Soportar ngRoute, ui-router, estados anidados, rutas parametrizadas, templates inline/URL, controllers, components, directives, DI anotada.
- [ ] Extraer ng-click/ng-submit/ng-change, ng-if/ng-show, modales conocidos, $state.go, $http/$resource; resolver referencias estáticas locales; preservar desconocidos sin inventar.
- [ ] Generar inventario independiente por commit, altas/bajas y relaciones; incremental por hashes/dependencias. Mantener fallback generic/manual para patrones no soportados.
**DoD:** fixture con nested routes, modal, endpoint dinámico y eliminación de ruta; identifica hallazgos con fuente, cero invocaciones IA, parser no rompe ante sintaxis no resuelta, test de invalidación. No tocar motor de demo ni comparación.

### W2 — P0 · Ejecución aislada by commit y diagnóstico
**Depende:** W0. **Ownership:** runner/runtime/pipeline de preparación, lifecycle.
- [ ] Resolver SHA antes de empezar; worktree limpio por revisión; build/install/serve reutilizando runner, config y branchOverrides, sin escribir código del repo original.
- [ ] Separar build/boot/ready/cancel/cleanup; errores accionables y logs sin secretos. Consentimiento explícito de comandos, sandbox/aislamiento y política de egress; no exponer credenciales del host.
- [ ] Reutilizar build seguro por fingerprint de SHA, receta, lockfile, herramientas. No reutilizar builds fallidos. Servidor local con puertos propios y autorización.
- [ ] Exponer session handle (URL, lifecycle, info de compatibilidad) a W3/W4.
**DoD:** arranca ambas refs del fixture, una puede usar receta distinta, cancela y limpia proceso/worktree; ninguna invocación IA; no modifica checkout del usuario. Fallo de build no dispara IA automáticamente.

### W3 — P0 · Demo y mock engine con estado
**Depende:** W0; integra con contrato de W2 y W1 cuando estén listos. **Ownership:** mocks, sessions/demo, fixtures.
- [ ] Intercepción central reusable por demo y capturas; priorizar fixtures explícitos, OpenAPI/DTO/tests, inferencia estática y finalmente resolución asistida.
- [ ] Handlers GET/POST/PUT/PATCH/DELETE con store temporal aislado por sesión/escenario, IDs/datos deterministas, errores/empty/loading controlados, reset y auth ficticia; contrato validado.
- [ ] Match por endpoint y contexto; soportar CORS/OPTIONS; mock común `scan/endpoints` debe estar activo donde corresponde y reconciliar cambios, no solo crear un JSON vacío una vez.
- [ ] Missing mock: interceptar, marcar bloqueado y ofrecer resolver/reintentar; nunca reenviar al backend por defecto. Bloqueo de fetch/XHR/WS/external requests no autorizados y cobertura de servidor según W2; no prometer SSR sin soporte.
- [ ] Abrir demo interactiva en sesión controlada; conservar eventos y formularios originales. No inyectar "éxito" ficticio en botones ignorando lógica real.
**DoD:** flujo login/listado/detalle/crear/editar/eliminar con datos ficticios verificables; reset reproducible, sesiones aisladas, tests de no egress y missing mock, cero IA con fixtures existentes.

### W4 — P1 · Exploración dinámica y documentación verificable
**Depende:** W0; implementable contra fake session de W2/W3 y datos de W1. **Ownership:** explorer + capture (coordinar con W3 para interception).
- [ ] Goto rutas candidatas y observar URL, DOM/ARIA, modales, tabs, cambios de estado, peticiones, errores; acciones reales por locators robustos (rol/nombre/test-id), no clicks arbitrarios infinitos.
- [ ] Exploración BFS/DFS acotada configurable: límites de tiempo, profundidad, acciones y estados, dedupe, reset/replay, exclusiones y allowlist de acciones destructivas en entorno simulado.
- [ ] Registrar precondiciones y resultados de cada transición, distinguir navegación observada y estática; no confundir login/redirección/pantalla en blanco con captura válida.
- [ ] Guardar artefactos PNG, ARIA, DOM normalizado, requests/console, grafo y metadata; cobertura explícita (descubierto/verificado/bloqueado); permitir importar pasos grabados/manuales para huecos.
**DoD:** fixture descubre página+modal+tab y flujo CRUD sin IA; captura determinista tras reset; bucle y fallo no bloquean run; grafo y reportes trazables.

### W5 — P1 · Snapshots por SHA, comparación y reportes
**Depende:** W0; programable con snapshots fixture antes de W4. **Ownership:** compare/compatibility/render/report y cache de snapshots, coordinación con W2/W4.
- [ ] Persistir snapshots propios de cada SHA/escenario; reutilizar base si fingerprint válido, reconstruir solo lo afectado (si incertidumbre, recapturar); no forzar regeneración total.
- [ ] Emparejar id+escenario+viewport; alias manual/candidato revisable para renombres. Separar incompatibilidades técnicas (entorno, viewport, escenarios no equivalentes) de cambios de inventario/contrato; conservar trazabilidad de fixtures equivalentes/adaptados. No forzar comparación de píxeles sin contexto comparable.
- [ ] Diferenciar added/removed de blocked/not-observed/incompatible; no inferir retirada por timeout/login/missing mock.
- [ ] Diff de pixel/ARIA/DOM, estilos computados específicos si son comparables, peticiones/errores y transiciones con resultado observado. Informes por rama y comparativos HTML/JSON/Markdown.
- [ ] Publicación atómica, reports parciales con advertencia, preservación de modo restyle/flow-audit y gates CI.
**DoD:** pruebas de cambio CSS (solo visual, cero IA), añadir/eliminar pantalla, cambio de flujo, fallo de captura, cambio de contrato y entorno incompatible; informe incluye evidencias y base no recapturada si es válida.

### W6 — P1 · IA opcional, coste y resolución puntual
**Depende:** W0 (contrato Unknown); integra cuando W1/W3/W4 generen incógnitas. **Ownership:** ai resolver/usage/config, sin invadir scanner ni ejecución.
- [ ] Extraer política de resolución del pipeline legacy; una tarea pequeña por unknown, contexto cerrado de fragmentos/evidencia, salida JSON validada, sin acceso libre al repo/terminal ni escritura de código/config.
- [ ] Cache por tipo+context hash+schema+modelo/versión; agrupación limitada de incógnitas equivalentes; no repetir sin nueva evidencia; validación determinista y un límite de reparación explícito.
- [ ] Presupuesto por tarea/ejecución, concurrencia, timeout, cancelación, contabilización de llamadas/tokens si disponibles. Si proveedor no permite límites duros o no emite coste, indicarlo antes de uso y restringir/require opt-in; no prometer cap financiero que el CLI no garantiza.
- [ ] Proveedores existentes como adaptadores; modelo único predeterminado (elección global), opciones avanzadas secundarias. IA desactivada por defecto para flujo básico.
**DoD:** tests con provider fake demuestran 0 llamadas en happy path y mismo input, una solicitud acotada ante fixture ausente, límite/cancelación y fallback manual; logs sin contexto sensible.

### W7 — P1 · Producto, UX y CLI
**Depende:** W0, trabaja contra contratos/mock backend; integra W2–W6. **Ownership:** UI/server endpoints de presentación, CLI y documentación de usuario.
- [ ] Flujo proyecto → ref → análisis/build → demo; pestañas Demo, Vistas, Flujos, Comparación; estado de cobertura y bloqueos visibles, no configuración de modelos como entrada obligatoria.
- [ ] Progreso real, logs, cancel/restart, recuperación, botón de reset, revisión manual de fixtures y resolución asistida explícita con presupuesto.
- [ ] CLI equivalente (nombres propuestos `analyze`, `demo`, `discover`, `snapshot`, `compare`) preservando opciones antiguas mediante compatibilidad documentada.
- [ ] Mantener Electron y release pipeline; actualizar README/USAGE/ARCHITECTURE/ROADMAP y capturas cuando el nuevo flujo exista, sin declarar soportes no probados.
**DoD:** e2e de importación a demo y comparación desde UI+CLI, estado incompleto accionable, navegación sin IA, documentación y pruebas de compatibilidad.

### W8 — P0 transversal · QA, benchmark real, salida de MVP
**Arranca con W0, prueba cada integración; owner QA independiente.**
- [ ] Matriz de fixtures: AngularJS router anidado, parámetros, carga diferida, login, CRUD, modal/tab, respuesta vacía/error, endpoint desconocido, cambio CSS, adición/retirada de ruta, cambio navegación, build fallido.
- [ ] Prueba con proyecto AngularJS real provisto por dueño, local/privado; evidencias anonimizadas y métricas reproducibles; no añadir su código a repositorio público.
- [ ] Gates: typecheck, unit, scripts, e2e Chromium, docs check/CI Linux+Windows según cobertura; pruebas de aislamiento/red, cancelación y caché. Añadir tests de regresión de legacy.
- [ ] Registrar tiempos por fases, rutas descubiertas/verificadas, bloqueos, endpoints simulados, número de modelos invocados y consumo real reportado. Comparar baseline; metas de reducción cuantitativa solo tras medir, no inventar ahorro.
**DoD:** cumple checklist de sección 7, defectos críticos cerrados, limitaciones documentadas y aprobación del mantenedor.

### W9 — P2 · Angular, React y extensiones
**Depende:** aprobación W8, no iniciar ampliación del scope hasta MVP AngularJS.
- [x] Angular (Router/templates/HttpClient/guards) y React (Router/JSX/client API); cada adaptador respeta los mismos contratos. Detalle: [W9-FRAMEWORKS](reorientation/W9-FRAMEWORKS.md).
- [ ] Generic runtime.
- [x] Añadir fixture y prueba real por framework antes de declarar soporte.
- [ ] Evaluar CI/PR comments y más escenarios tras evidencia.
**DoD:** contratos sin bifurcar el motor, demo y comparación probadas con cada framework habilitado.

## 6. Orden de ejecución y aislamiento de agentes

```mermaid
flowchart TD
    W0[W0: Contratos y baseline] --> W1[W1: Analyzer AngularJS]
    W0 --> W2[W2: Runtime]
    W0 --> W3[W3: Demo/mocks]
    W0 --> W4[W4: Exploración]
    W0 --> W5[W5: Snapshots/diff]
    W0 --> W6[W6: IA puntual]
    W0 --> W7[W7: UI/CLI]
    W0 --> W8[W8: QA transversal]
    W1 --> I[Integración incremental]
    W2 --> I
    W3 --> I
    W4 --> I
    W5 --> I
    W6 --> I
    W7 --> I
    I --> W8
    W8 --> W9[W9: Otros frameworks]
```

**Ola 0:** W0 y baseline W8; PR de contratos aprobado primero.  
**Ola 1:** W1, W2, W3, W6 en paralelo sobre contratos estabilizados; W5/W4/W7 pueden desarrollar contra fixtures/fakes, sin asumir implementación.  
**Ola 2:** integrar W1+W2+W3 (demo funcional) → W4 (observaciones) → W5 (reportes); W6 y W7 integran en paralelo con doubles y se validan de extremo a extremo al final.  
**Ola 3:** W8 valida real/CI; activar el flujo nuevo por defecto solo tras gates; W9 después.

Propuesta de ramas: `reorientation/w0-contracts`, `reorientation/w1-angularjs`, …, `reorientation/w9-frameworks`; integración en rama técnica `reorientation/integration` creada después de W0; PR pequeños por workstream, revisar y fusionar respetando dependencias. Los agentes no empujan a main, no cambian archivos ajenos sin coordinación, no duplican tipos, no alteran esquemas tras freeze sin ADR. Un integrador es responsable de `types.ts`, composición de `pipeline.ts`, interfaces de server/CLI compartidas y migraciones; acordar ownership antes de cada PR. Si una tarea depende de código aún no disponible, usar fixture/double del contrato y dejar el punto de integración explícito; no inventar APIs. Rebase contra integración antes de merge, CI verde y revisión humana.

**Formato de entrega de cada agente:** ID Wn, objetivo, ficheros, contrato usado, cambios, comandos de prueba/resultados, riesgos/limitaciones, siguiente dependencia. Cada PR vincula al plan y a la tarea correspondiente; no abrir "refactors generales" fuera de alcance. Las tareas anteriores se pueden convertir en issues separadas cuando el mantenedor decida asignarlas.

## 7. Definition of Done del MVP (gate global)

- [ ] La app AngularJS real se importa, identifica y ejecuta con cero IA, salvo petición explícita para resolver una incógnita.
- [ ] Login ficticio y navegación real con listado/detalle/modal/tab/CRUD, sin tráfico a backend real; reset reproduce datos y resultados.
- [ ] El catálogo de vistas y grafo distingue evidencia estática, observada, no observada y bloqueada.
- [ ] Se puede documentar una sola rama aunque no exista comparación; capturas y manifest consultables.
- [ ] Dos commits del mismo proyecto generan inventarios independientes; cambio CSS solo visual, pantalla añadida/eliminada y navegación modificada correctamente diferenciados; fallos no clasificados como retiradas.
- [ ] Repetición sin modificaciones reutiliza resultados válidos y no llama IA; cambios CSS no llaman IA; cache de incógnitas evita pagar de nuevo.
- [ ] Si un build o mock falla, la UI/CLI muestran diagnóstico, evidencia y opción manual/IA opt-in; no hay ciclo de reparación abierto.
- [ ] No se introducen secretos, tráfico real no autorizado ni mutaciones del checkout original; logs y artefactos no exponen datos reales.
- [ ] Legacy funciona durante la migración o existe un camino explícito de compatibilidad/rollback; schemas versionados y CI verde.
- [ ] QA de AngularJS real y fixtures completado, cobertura/latencia/coste medidos, limitaciones descritas; propietario aprueba el MVP antes de ampliar frameworks.

## 8. Preguntas abiertas para W0 (no bloquean aprobar el plan)

- Qué aplicación AngularJS real se usa de referencia, receta de arranque y escenarios de prueba autorizados (privados).
- Estrategia exacta de sandbox/egress según plataforma y dependencias de build; no afirmar "offline" si una instalación requiere descargar paquetes.
- Elección de parsers y API de sesión según compatibilidad real, versionado de snapshot y migración de catálogos manuales.
- Umbral de cobertura/latencia objetivo según baseline. No se fija un % de ahorro sin medir.

**Prioridad de producto:** entregar primero una demo navegable de la aplicación real. A partir de ella, documentación verificable y comparación. La IA nunca sustituye la evidencia.
