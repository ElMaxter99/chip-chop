# W5 · Snapshots, comparación e informes

Implementa `SnapshotStore`, `SnapshotComparator` y `ReportRenderer` del [ADR 0001](../adr/0001-reorientation-contracts.md). Nada de esto llama a la IA, a la red ni al navegador, y ningún comando lo usa hasta que se componga `pipeline-v2.ts`.

## Uso

```ts
import { DiskSnapshotStore } from "./snapshots/index.js";
import { compareSnapshots, gateReasons } from "./compare-v2/index.js";

const store = new DiskSnapshotStore(projectDir);
if (!(await store.findReusable(key))) {
  const writer = await store.begin(key);
  try {
    // El explorador escribe con writer.artifacts; el inventario va en inventory.json.
    await writer.publish(manifest);
  } catch (error) {
    await writer.abort();
    throw error;
  }
}
const { report, files } = await compareSnapshots({ projectDir, base, head, fixtures: { base: fixturesBase, head: fixturesHead } });
const reasons = gateReasons(report, "restyle"); // vacío = pasa
```

`thresholds` fija los umbrales de píxeles. Los comandos y la app usan los de `compare` de `.chipchop/config.yaml` (`thresholdsOf`).

## Almacén

- Se escribe en `snapshots/.staging/<id>/`, el manifiesto va al final y la carpeta se renombra. Una carpeta sin manifiesto no es un snapshot.
- `publish` añade a `artifacts` todo lo escrito con el `ArtifactSink` y rechaza un manifiesto que no corresponda a su clave o que liste archivos no escritos.
- Un snapshot `complete` que cite un inventario o una captura no escritos se rechaza. El mismo escritor puede publicarlo como `partial`, que nunca se reutiliza.
- `findReusable` comprueba que está todo lo citado y el hash de cada archivo: un snapshot dañado se vuelve a capturar.
- Dos ejecuciones con la misma clave se turnan con un bloqueo por carpeta, así que una parcial nunca desplaza a una completa. Un bloqueo de más de 2 minutos se considera abandonado.
- Al reemplazar un snapshot hay un instante en que no existe ninguno. Si el proceso muere justo ahí, se vuelve a capturar; nunca queda uno a medias.

## Cómo se clasifica

| Resultado | Cuándo |
|---|---|
| `identical` / `visual-only` | Solo cambian (o no) los píxeles, y el resto de la evidencia existe en los dos lados |
| `structural` | Cambia el árbol ARIA o el DOM |
| `behavioral` | Cambian las peticiones o hay errores de consola nuevos. Las posiciones de la pila no cuentan: el mismo mensaje solo es nuevo si sale de más sitios que antes |
| `incomparable` | Falta la captura, está en blanco o las condiciones no son equivalentes |
| `removed` / `added` | El otro lado miró donde debía estar y no estaba |
| `notObserved` / `blocked` | No se pudo comprobar, con el motivo |

Un estado que falta solo es `removed` (y `added`, en sentido contrario) si su ruta o su padre se verificaron sin bloqueos y la acción que lo abre se ejecutó sin que apareciera, o ya no está en el inventario; o si su ruta ya no está en el inventario y la exploración terminó. Que la exploración esté completa no basta: pudo no probar esa acción. Las transiciones siguen la misma regla.

Condiciones de captura:

- Navegador, sistema, idioma, zona horaria, hora, semilla o configuración distintos: no se compara nada (`environment-mismatch`).
- Ventana de otro tamaño: solo se descarta esa ventana (`viewport-mismatch`).
- Receta de build distinta: es un cambio de la app, se compara y se avisa (`build-recipe-changed`).
- Servicios o datos simulados distintos: si se pasan los `FixtureSet`, solo se descartan los estados que usan lo que cambió, y un estado que falta por tener otros datos es `notObserved`; sin ellos no se compara nada.

## `.chipchop/aliases.yaml`

Propuesta para la decisión pendiente 4 de [WORKSTREAMS](WORKSTREAMS.md#6-decisiones-pendientes):

```yaml
version: 1
routes:
  /contacts/:id: /people/:id
states:
  st_0123456789abcdef: st_fedcba9876543210
```

Lo que cuelga de una ruta o un estado renombrado (modales, pestañas) se empareja solo. Sin alias, dos pantallas que comparten componentes aparecen como posible renombrado, pero siguen contando como retirada y nueva.
