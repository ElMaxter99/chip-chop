# Composición del motor v2 (W0)

`packages/core/src/pipeline-v2.ts` es la única composición del motor v2. Une el análisis (W1), la ejecución por commit (W2), el backend simulado (W3), la exploración (W4, `PlaywrightExplorer` por defecto; `ports.explorer` lo sustituye en las pruebas) y los snapshots y la comparación (W5). La resolución con IA (W6) solo se usa si alguien la pide. El consumidor (W7, la CLI y el servidor) la usa solo cuando `resolveEngineMode(config) === "v2"`. El pipeline legacy no cambia.

No hay callbacks de permiso: cada paso que ejecuta código del proyecto recibe el consentimiento como argumento, así la CLI y el servidor lo piden igual.

## Pasos

| Función | Qué hace | Ejecuta código del proyecto | Llama a la IA |
| --- | --- | --- | --- |
| `prepareRevision({ projectDir, ref, scenario?, recipe?, passthrough?, config? })` | Resuelve el ref a un SHA, elige adaptador y receta, analiza el commit desde Git (sin checkout) y pone al día el escenario de fixtures con las llamadas de esa revisión. | No | No |
| `openRevisionDemo({ prepared, consent, unisolatedConsent?, fixtures?, headed?, startPath? })` | Arranca la revisión y abre la app original con el backend simulado (`DemoSession` de W3). `close()` cierra el navegador y la sesión de W2. | Sí, con permiso | No |
| `captureRevision({ prepared, consent?, unisolatedConsent?, fixtures?, reuse?, limits?, viewports?, seedFlows? })` | Devuelve el snapshot completo de la clave si ya existe; si no, arranca, explora y publica. | Solo si no reutiliza | No |
| `compareRevisions({ base, head, formats? })` | Captura cada lado (reutilizando) y publica el informe con `compareSnapshots` de W5. | Solo lo que no se reutiliza | No |
| `resolveUnknowns({ revision, unknowns, session, authorized? })` | Hace a W6 las preguntas de las incógnitas que se le pasan. Solo cuando una persona lo pide. | No | Sí, con `AiConsent` en la `ResolutionSession` |

Ayudantes: `executionConsentFor(prepared, grantedBy)` crea el permiso con exactamente los `commands` y el `buildRecipeHash` de la preparación; `recipeFromConfig`, `staticCandidates`, `preparedUnknowns` y `captureLimits` son puros y se prueban aparte.

## Receta

Argumento `recipe` > `config.yaml` (`build`, `serve` y `branchOverrides` del ref; un `build` parcial de rama conserva el resto del compartido, como el runner legacy) > detección del adaptador. Sin ninguna, `PipelineV2Error` `no-recipe`. En Angular y React, una receta estática que no diga nada de `historyFallback` responde con la página a todas las direcciones.

## Permisos y fallos

- Sin `consent` y con algo que ejecutar: `RuntimeFailureError` `consent-missing`, con los comandos en `hint`. No arranca nada.
- Los fallos de W2 salen tal cual. Con `isolation-unavailable` se pide `UnisolatedConsent` aparte y se repite con el mismo `recipeHash`.
- `PipelineV2Error`: `no-adapter`, `no-recipe` e `inconsistent-input` (fixtures editadas sin volver a sellar, o receta que no es la de la revisión).

## Caché y reutilización

- Se reutiliza por defecto. `reuse: false` captura de nuevo (la persona lo pidió).
- Antes de mirar la caché se valida el escenario y se recalculan sus hashes y el de la receta: nunca se reutiliza ni se publica bajo una clave que no describe lo que se ejecuta.
- La clave (`snapshotKey`) incluye el commit, el escenario y el entorno de captura. En `configHash` entran los límites, los flujos semilla, `passthrough` y las versiones de contratos, adaptador, motor de mocks y explorador: si cambia uno de ellos, se captura de nuevo.
- Si otra ejecución publicó antes un snapshot completo de la misma clave, la nuestra no lo sustituye y se devuelve el publicado (`reused: true`, `published.published === false`).

## Incógnitas

- Las del análisis, las de fixtures que faltan (recalculadas con las fixtures que se usan de verdad), las de los mocks y las del explorador se guardan en `.chipchop/cache` con `ResolutionStore` (W6). Si el contexto no cambia, se conservan su estado y sus intentos.
- Al reutilizar, las incógnitas salen de los ids del snapshot, leídas del almacén: una incógnita descartada o resuelta no vuelve a aparecer abierta.
- `resolveUnknowns` no reintenta nada por su cuenta (solo lo de `authorized`). Una incógnita cuyo fragmento ya no existe se omite (`fragment-unavailable`) sin bloquear las demás. Las respuestas son propuestas: se aplican fuera (`withHandler`) y vuelven como `fixtures`.

## Limpieza y cancelación

- La señal se comprueba antes de arrancar, antes de abrir los mocks y antes de publicar: una captura cancelada no publica nada.
- Pase lo que pase se aborta el staging, se cierra la sesión de mocks y se dispone la sesión de W2, en ese orden y aunque falle uno de los pasos. El explorador (W4) cierra sus propios contextos y navegador, también al fallar o al cancelar.

## Seguridad de la exploración

La captura automática admite formularios de alta y edición si el inventario identifica sus llamadas y cada escritura tiene un handler CRUD del mismo método y patrón. Solo se aplica con el motor de mocks integrado, sin passthrough configurado y sin una política explícita de mutaciones. Los borrados y otras mutaciones requieren `limits: { destructiveActions: "allowlist", allowlist: [ids] }`. Cada intento restaura los datos del escenario, crea un contexto de navegador nuevo y reproduce su ruta de entrada. Las escrituras sin mock quedan bloqueadas y nunca pasan al servidor de la app. Con `limits: { destructiveActions: "deny" }` no se guarda ningún formulario, y esa captura no se comparte con la automática.

## Importación sin fixtures

El analizador identifica llamadas AngularJS con método, patrón y evidencia de código. La captura puede generar respuestas a partir de un `openapi.json` 3.x en la raíz de la revisión cuando el método y la ruta coinciden con una llamada estática al mismo origen. Las fixtures manuales tienen prioridad. Sin un contrato de respuesta suficiente quedan incógnitas con fragmentos de código cuando están disponibles. No se infiere un contrato completo a partir de propiedades sueltas del DOM, URL dinámica, autenticación ni esquemas remotos. Ampliar la inferencia a DTO, consumidores y esquemas fuera de la raíz merece una PR propia.

## Alcance del informe

El informe separa rutas verificadas, vistas verificadas y transiciones ejecutadas, estáticas, bloqueadas o fallidas. El resultado de una transición se compara con el observado en la otra revisión. Una captura idéntica no verifica una transición estática. La telemetría sigue bloqueada en la red: si la vista se renderiza sin la llamada externa, el explorador registra esa incógnita como degradada en la captura. Antes de observarla puede aparecer como posible bloqueo; no se supone que un servicio externo sea prescindible por su nombre.

## Métricas

Cada captura y cada resolución añade una línea a `.chipchop/metrics/runs.jsonl`, también si falla o se cancela. El camino principal mide 0 llamadas a la IA. `resolveUnknowns` mide las llamadas que hizo en esa ejecución.
