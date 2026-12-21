# W3 · Motor de mocks y demo

Implementa los puertos `MockEngine` y `MockSession` de los [contratos v1](../adr/0001-reorientation-contracts.md). Código en `packages/core/src/mocks/` y `packages/core/src/demo/`. Nada del flujo legacy lo usa: lo conectarán W4, W7 y la composición v2, solo con `engine: v2`. No llama a la IA.

## Uso

```ts
import { demoNetworkPolicy, loadFixtureSets, withHandler } from "./mocks/index.js";
import { openDemo } from "./demo/index.js";

const [fixtures] = loadFixtureSets(projectDir);            // .chipchop/fixtures/<escenario>.fixtures.json
const policy = demoNetworkPolicy({ staticFiles: await session.staticFiles(), passthrough: config.passthrough });
const demo = await openDemo({ runtime: await session.whenReady(), fixtures, policy, startPath: "/#!/contacts", headed: true });
demo.missing();                                            // Unknown[] «missing-fixture»
await demo.reset({ fixtures: withHandler(demo.fixtures, handler) }); // resolver y reintentar
await demo.reset();                                        // vuelve a la semilla
await demo.close();
```

Quien no use la demo (W4) crea el navegador con `ISOLATED_BROWSER_ARGS`, el contexto con `serviceWorkers: "block"` y llama a `session.attach(context)` antes de abrir ninguna página; si ya hay alguna, `attach` falla y cierra el contexto.

## Reglas

**Quién responde.** Gana el primer handler de la lista que coincide (método, ruta, query y cuerpo; misma sintaxis que los mocks legacy).

| Petición | Orden |
|---|---|
| XHR y fetch | handlers → política de red → bloqueo |
| Página (`document`) | política → handlers → bloqueo: un mock `/**` nunca sustituye a la app |
| Otros archivos | handler sin comodín → política → handlers → bloqueo |

**Bloqueos.** Mismo origen: `missing-mock`. Otro origen: `egress-denied`. WebSocket y EventSource: `unsupported-protocol`. Una llamada de API bloqueada lleva su `Unknown`, una por endpoint: los ids de la ruta se reducen a `:id` y los valores de la query no aparecen. La gravedad es `blocker` también en otro origen, porque el API de la app puede vivir allí. Solo baja a `degraded` lo que alguien declara prescindible: `new StatefulMockEngine({ nonEssential: ["https://stats.example.com/**"] })`. La red la bloquea igual. W4 puede bajarla además si comprueba que la vista funciona.

**Incógnitas que W6 puede resolver.** El motor no conoce el código. `callSites(inventory, tree)` se lo da: `new StatefulMockEngine({ callSites })`, `openDemo({ missing: { callSites } })` y `reconcileFixtures(set, calls, callSites)`. Con él, la `Unknown` apunta a la línea que hace la llamada y a los componentes que usan el servicio, y `createTask` de W6 la acepta. Es la misma pregunta en todos los escenarios: se responde una vez y la persona decide en cuáles aplica el handler. Sin él, o si la llamada no está en el inventario, comparte línea con otra, no fija el método (`ANY`) o la ruta (`*`), o es GraphQL, el fragmento solo identifica el endpoint y la resuelve una persona.

**Red.** `DEFAULT_NETWORK_POLICY` no deja pasar nada por XHR, y AngularJS carga así sus plantillas. `demoNetworkPolicy()` añade solo rutas concretas: los archivos que sirve la app (`session.staticFiles()` de W2, o `staticFilesIn(carpeta)` sin esa sesión) y los patrones `passthrough` que autoriza la persona. La extensión no basta: `/api/informe.html` se bloquea si no es un archivo conocido. Si la app usa su propio servidor (`serve.kind: "command"`), W2 no puede dar la lista y hay que declarar las rutas en `passthrough`. Solo pasan lecturas (GET y HEAD). Cada salto de una redirección vuelve a pasar por la política. Los archivos permitidos los pide Node, así que el navegador de la demo funciona sin resolver ningún nombre.

**Desacoplar.** Tras `detach()`, `close()` o un `attach` fallido, el contexto se queda sin red: las barreras no se retiran. Si faltó por instalar alguna, el contexto se cierra. Se le puede acoplar otra sesión.

**Datos (`crud`).** `POST` crea (201) y continúa los ids de la semilla (`c-003` → `c-004`, `3` → `4`; si no hay patrón, se derivan de `seed`). Un id borrado no se reutiliza. `PUT` sustituye; `PATCH` y `POST` sobre un elemento cambian solo lo enviado. `DELETE` da 204; un id que no existe, 404.

**Sesión ficticia.** Las cookies y `localStorage` se escriben una vez, antes de abrir la app, de modo que cerrar sesión en la app se mantiene al recargar. `MockSession.reset()` restaura el backend; `DemoSession.reset()` restaura además el navegador.

**Validación.** `validate()` comprueba esquema, hashes, ids, colecciones y contratos de respuesta. Una credencial con formato real es un error; un correo fuera de los dominios de prueba (`example.com`, `*.test`), un aviso. Los mensajes no citan el valor.

## De dónde salen los fixtures

1. Los explícitos de `.chipchop/fixtures/`. `writeFixtureSet` nunca sobrescribe un archivo.
2. Los mocks legacy: `fixturesFromLegacyFlows` crea un escenario por flujo y `fixturesFromLegacy`, uno con los mocks indicados. Solo leen. Las respuestas `{}` del esqueleto `scan/endpoints` no se convierten: cuentan como fixture que falta.
3. OpenAPI 3 (`openApiCalls`) y el inventario de W1 (`inventoryCalls`), con `reconcileFixtures`: añade lo que se puede deducir de un esquema o de una colección conocida, devuelve como `Unknown` lo que no, y señala los handlers que el código ya no usa sin borrarlos.

## Limitaciones

- Contratos v1 no tienen cuerpos binarios: un mock legacy con PDF o imagen queda como fixture que falta (`legacy-binary-body-unsupported`). Haría falta un campo opcional nuevo en `MockResponse` (MINOR, PR del integrador).
- Un `crud` no admite `delayMs`; `loadingScenario` retrasa handlers estáticos y listados, y en ese escenario el listado es fijo.
- `list` devuelve la colección entera: no filtra, ordena ni pagina por query.
- Un WebSocket abierto dentro de un Worker lo corta el aislamiento del navegador, no la intercepción, así que no aparece en `events()`.
- WebRTC no se intercepta ni se ha probado.
- Si el servidor de la app (W2) consulta por su cuenta un backend (SSR, proxy de desarrollo), esa petición no pasa por el navegador y este motor no la ve. Según W2, su modo `isolated` la corta y `unisolated` no: una demo en ese segundo modo no debe presentarse como aislada.
- No se deducen fixtures de DTO ni de tests del proyecto.
