# W1 · Analizador de AngularJS

`AngularJsAdapter` (`packages/core/src/adapters/angularjs/`) implementa `FrameworkAdapter` para AngularJS 1.x. Lee un commit a través de `SourceTree`, sin ejecutar nada, sin red y sin IA, y devuelve su `AppInventory`, las `Unknown` y los `Diagnostic`.

## Cómo funciona

1. **Cada archivo se convierte en hechos** (`script.ts`, `html.ts`). Los hechos dependen solo de la ruta y del contenido, no del commit.
2. **Los hechos de un commit se enlazan** (`linker.ts`): rutas completas, plantilla de cada vista, de qué método sale cada acción y qué peticiones, diálogos o rutas alcanza.

Entre commits solo se reutiliza el paso 1, por hash de contenido. Por eso el resultado es el mismo con `previous` que sin él.

| Archivo | Contenido |
|---|---|
| `parse.ts`, `scope.ts`, `symbols.ts` | Parser, ámbito de variables y valores conocidos sin ejecutar |
| `script.ts`, `html.ts`, `facts.ts` | Hechos de cada archivo |
| `linker.ts`, `urls.ts` | Inventario del commit |
| `project.ts`, `sources.ts` | Detección, receta de arranque y selección de archivos |
| `analysis-cache.ts` | `.chipchop/cache/inventory/<commit>/angularjs@<versión>.json` |

## Parsers

- **`@babel/parser`** para JavaScript y TypeScript: posiciones exactas y recuperación de errores leves.
- **`acorn-loose`** solo cuando Babel no puede con el archivo: conserva la parte legible, marca la evidencia como `low` y levanta una `Unknown`.
- **`parse5`** para las plantillas.

Los tres son JavaScript puro. Babel sustituye al `acorn` que proponía WORKSTREAMS §6 porque `acorn` no lee TypeScript.

## Criterios

- Un valor que ocupa un segmento entero de la URL es un parámetro (`"/contacts/" + id` → `/contacts/:id`). En cualquier otro caso la URL queda con comodín, `resolved: false` y una `Unknown`.
- Una plantilla que se incluye a sí misma se analiza una vez y se avisa con `recursive-template`.
- Dos estados de ui-router con la misma URL son una sola ruta, porque `routeId` depende solo del patrón.
- Una petición hecha fuera de un servicio registrado se agrupa en un servicio `<componente>:$http`.
- `destructive` es verdadero si la acción alcanza una petición que cambia datos (salvo sesión o búsqueda) o, con destino desconocido, si su nombre indica borrado.
- La receta de arranque se devuelve solo si no hay duda. Si no, es `null` y decide la persona.

## Lo que no cubre

- Plantillas Pug/Jade, Restangular, `$dialog` y WebSocket: se avisan, no se analizan.
- Rutas, estados o plantillas calculados al ejecutar: quedan como `Unknown`.
- En `$resource`, `query` y `save` se listan sin los parámetros finales de la URL; un `save` que sí los envía no se distingue.
- El contrato no tiene relación servicio → servicio: la dependencia indirecta se expresa como `component-uses-service` con una nota.

## Uso

```ts
const store = new MemoryFactStore();
const adapter = new AngularJsAdapter({ facts: store });
const stored = await loadAnalysis(projectDir, otherCommit, store);
const output = await adapter.analyze({ revision, tree, previous: stored?.previous });
await saveAnalysis(projectDir, output, store);
```
