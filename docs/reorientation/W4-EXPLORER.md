# W4 · Exploración dinámica

Implementa el puerto `Explorer` de los [contratos v1](../adr/0001-reorientation-contracts.md). Código en `packages/core/src/explorer/`. Nada del flujo legacy lo usa: lo conectará la composición v2, solo con `engine: v2`. No llama a la IA, no lee el código fuente y solo abre apps servidas en este equipo.

## Uso

```ts
import { PlaywrightExplorer } from "./explorer/index.js";

const mocks = await engine.openSession({                   // StatefulMockEngine de W3
  fixtures, sessionId, appOrigin: runtime.baseUrl,
  policy: demoNetworkPolicy({ staticFiles: await session.staticFiles(), passthrough }),
});
const result = await new PlaywrightExplorer().explore({
  runtime, mocks, inventory, fixtures, viewports, limits, artifacts: draft.artifacts, seedFlows, onEvent, signal,
});
```

`staticFiles` es imprescindible: sin él se bloquean las plantillas que AngularJS pide por XHR. `new PlaywrightExplorer({ timeouts })` cambia los plazos de cada paso (acción 5 s, estabilizarse 10 s, página colgada 30 s).

## Cómo explora

1. Averigua qué ruta abre la app por sí sola y empieza por ella.
2. Abre las rutas sin parámetros y después las que los tienen. El valor sale, por este orden, del primer enlace visto en la app, de las colecciones simuladas y del ejemplo del inventario.
3. Repite los flujos grabados (`seedFlows`), que cubren lo que no se alcanza solo.
4. Prueba las acciones de cada estado nuevo, en anchura (`bfs`) o en profundidad (`dfs`).
5. Vuelve a cada estado en los demás viewports, solo para capturarlo.

**Cada acción empieza en una sesión limpia:** reinicia los mocks, abre otro contexto de navegador y repite el camino hasta el estado. El resultado de una acción no depende de lo probado antes. Si el camino ya no lleva al mismo sitio, la transición queda como no reproducible.

## Qué es un estado

| Estado | Cuándo | Variante |
|---|---|---|
| Página | una ruta del inventario con contenido | `default` |
| Diálogo o panel | aparece algo encima que no estaba al entrar | nombre del enlace o componente que lo abre |
| Pestaña | otra distinta de la inicial | `tab:<clave>` |
| Error | mensaje de alerta nuevo, no de éxito | `error:<código HTTP>` o su clave |
| Vacío | mensaje de lista vacía | su clave |

Las claves salen del código de la vista (`ng-if`, `ng-click`, test-id…), nunca del texto visible: traducir la app no cambia los ids. Un diálogo o una pestaña cuelgan siempre de la página. Un estado sin capturas válidas no es `verified`:

| Qué pasa | Resultado |
|---|---|
| Redirige a un login | ruta `blocked` y una sola incógnita `auth-flow` para todas las rutas afectadas |
| Falta un fixture de la propia app | ruta `blocked` y la incógnita de W3 |
| Se bloquea una llamada a otro origen y la vista funciona | ruta `verified`; la incógnita baja a `degraded` |
| Pantalla en blanco, captura de un solo color, carga que no acaba, vista vacía tras un error u otra redirección | `unreachable` |
| El parámetro no existe en los datos (404) | prueba otro valor; si no hay, `unreachable` |
| Ruta excluida o a la que no se llegó | `discovered` |

## Qué acciones prueba

- Una fila representa a toda la lista. Los enlaces del menú cuentan por destino y se prueban una vez por ejecución.
- Rellena los formularios con valores ficticios que respetan tipo y límites. Cada campo es una transición y el envío las cita como precondiciones.
- Lo que modifica o borra datos solo se ejecuta si `destructiveActions` es `allowlist` y su id está en `allowlist`. Lo decide el inventario; si la acción no está en él, sus palabras («Eliminar», `delete`, `remove`…).
- `exclude` admite patrones de ruta (`/admin/**`) y selectores CSS.
- La navegación que anuncia el código y nadie probó aparece aparte, con `origin: static` y resultado `not-observed`.

Al llegar a un límite o cancelar se conserva lo observado, con `status` y `stoppedBy`. Repetir un camino conocido no gasta acciones.

## Artefactos

`states/<stateId>/<viewport>.{png,aria.yml,dom.html,requests.json,console.json}`. Se quitan el puerto local y lo que cambia entre ejecuciones; dos exploraciones iguales dan los mismos bytes. `requests.json` solo lleva llamadas de API con su decisión, sin los archivos propios de la app.

## Limitaciones

- **Evidencia de ejecución.** `ExplorationResult` no tiene dónde devolver objetos `Evidence`. Los estados y transiciones citan la evidencia del inventario; lo observado se traza con artefactos, `attempts` y `reproducible`. Haría falta un campo opcional `evidence?` (MINOR, PR del integrador).
- **Incógnitas propias.** `auth-flow` y `dynamic-route` llevan un hash que identifica la pregunta, no el código, así que W6 no puede resolverlas: decide una persona.
- `StaticMockEngine` no intercepta un navegador. Con él la exploración termina en `partial` por `error`, con su diagnóstico.
- Siempre reinicia los mocks antes de cada acción, sea cual sea `resetPolicy`.
- Explora solo en el primer viewport: lo que solo existe en otro tamaño (un menú móvil) no se descubre.
- No prueba el envío de formularios vacíos o no válidos, ni rellena campos con `pattern` o de archivo. No explora ventanas nuevas ni captura diálogos nativos: lo anota en los diagnósticos.
- Un contenido que solo tiene la segunda fila de una lista no se descubre sin un flujo grabado.
- Probado con la app de QA, la demo AngularJS y apps de prueba con fallos, en Linux y Chromium. No se ha probado con una app AngularJS real ni en Windows o macOS.

## Integración

- `configHash` del snapshot debe incluir `id` y `version` del explorador, los límites, los viewports y los flujos: cambiarlos cambia lo que se observa.
- `src/qa/integrated-acceptance.e2e.ts` pasa la suite de aceptación de W8 con W2, W3, W4 y W5 reales.
