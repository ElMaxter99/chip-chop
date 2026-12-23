# Reconducción · runtime aislado (W2)

Implementa `RuntimeProvider` y `SourceTree` de los [contratos v1](../adr/0001-reorientation-contracts.md) en `packages/core/src/runtime/`. No lo usa ningún comando todavía: lo conecta `src/pipeline-v2.ts` detrás de `engine: v2`.

## Uso

```ts
import { GitRuntimeProvider, gitSourceTree, recipeCommands, resolveRevision } from "./runtime/index.js";

const picked = await resolveRevision(projectDir, "feature/x"); // repoId, ref, commit, resolvedAt
const tree = await gitSourceTree(projectDir, picked.commit);    // para W1: sin checkout
// W1 aporta framework, adapter y recipe; con ellos se completa la ProjectRevision.
const session = await new GitRuntimeProvider().start({ projectDir, revision, recipe, consent, reuseBuild: true });
const { baseUrl } = await session.whenReady();
await session.dispose();
```

- `start()` devuelve la sesión enseguida; el progreso se lee en `info()` y el final en `whenReady()`, que rechaza con `RuntimeFailureError` (un `Error` con los campos de `RuntimeFailure`).
- `consent.commands` debe contener **todos** los comandos que se van a ejecutar (`recipeCommands(recipe)`), además del `recipeHash`. Con la lista vacía y una receta con comandos, el arranque termina en `consent-missing`.
- Todas las rutas (`recipe.cwd`, `serve.dir`, las de `SourceTree`) son relativas a la **raíz del repositorio**, como define `RelPath`, también si `projectDir` es una subcarpeta. `serve.entry` es relativa a `serve.dir`. Si es el `index.html` de una subcarpeta, `baseUrl` incluye esa carpeta, para que sus rutas relativas funcionen.
- `serve.url` tiene que ser `http://localhost:{port}` o `http://127.0.0.1:{port}`, con o sin ruta. El puerto lo elige ChipChop.
- `buildFingerprint` es provisional hasta que termina `resolve-ref`: antes no se conocen el lockfile ni las versiones de las herramientas.
- `session.staticFiles()` da los archivos que W3 puede dejar pasar por XHR. Ver [Archivos autorizables](#archivos-autorizables).
- Abortar `request.signal` equivale a `cancel()`, también cuando la app ya está lista.

## Qué hace en cada fase

| Fase | Qué ocurre |
|---|---|
| `resolve-ref` | Comprueba que el commit existe. La rama no se vuelve a mirar. |
| `checkout` | `git worktree` propio en `.chipchop/cache/worktrees/`, sin ejecutar los hooks del usuario. |
| `install` | Única fase con red. |
| `build` | Sin red. Si termina bien, la carpeta se guarda en `cache/builds/<fingerprint>/<sistema>-<arquitectura>/`. |
| `boot` | Servidor estático propio o comando del proyecto, y espera a que la página esperada responda 2xx. |

Si hay un build guardado del mismo commit, receta, lockfile y versiones, `install` y `build` no se ejecutan. El build fallido o cancelado no se guarda. Al terminar, fallar o cancelar se paran los procesos y se borra el worktree; los que dejó un proceso de ChipChop que murió se borran en el siguiente arranque.

La app está lista cuando `serve.url` + `serve.readyPath` responde 2xx. Las redirecciones se siguen solo dentro de la propia app; una que lleve a otro origen o puerto no se sigue y no cuenta. Un 4xx tiene 10 segundos para cambiar y un 5xx hasta el límite de arranque, porque algunos servidores de desarrollo responden así mientras compilan. Después el arranque falla con `boot-failed` e indica qué respondió. Si la portada exige iniciar sesión con un 401, `readyPath` debe apuntar a una página pública.

**Node.** Si la receta o `.nvmrc` piden una versión que no está en el equipo (ni con nvm), se descarga la oficial de `nodejs.org` a `.chipchop/cache/node/`, se comprueba con su suma SHA-256 publicada y se usa solo para esa app. No se instala nada en el equipo; borrar la carpeta la quita. Ocurre al ejecutar con permiso, nunca al analizar. Si no se puede descargar, el error dice qué versión falta.

No hay reintentos automáticos: el legacy cambia `npm ci` por `npm install` si falla, y aquí eso sería un comando sin permiso. Se propone en `failure.hint`.

## Archivos autorizables

AngularJS pide sus plantillas (`templateUrl`) por XHR y W3 bloquea todo XHR que no tenga una ruta exacta autorizada. De dónde sale esa lista depende de quién sirve la app:

| `serve.kind` | Lista |
|---|---|
| `static` | `await session.staticFiles()`: todo lo que responde el servidor de ChipChop |
| `command` | `await session.staticFiles(candidatas)`: solo las candidatas que se confirman |

Las candidatas son rutas URL exactas que aporta quien compone el flujo: las plantillas del inventario de W1 o una lista que configure la persona. No se admiten comodines. Una candidata se confirma si existe un archivo con esa ruta en la revisión **y** el servidor devuelve exactamente su contenido. Si no hay archivo, ni siquiera se pide, porque podría ser una API.

```ts
const staticFiles = await session.staticFiles(templatePaths);
const policy = demoNetworkPolicy({ staticFiles, passthrough: config.passthrough });
```

Sin candidatas devuelve `undefined`, y lo no confirmado sigue bloqueado. Hay casos legítimos que no se confirman: plantillas que el servidor transforma o genera en memoria, y las de `node_modules` o `bower_components`. Para esos queda `passthrough`, que autoriza una persona.

## Aislamiento

`isolated` significa dos cosas concretas: el checkout y su `.git` están protegidos contra escritura, y build y servidor corren sin red. La instalación puede usar la red, con consentimiento. **No es un sandbox para código no confiable ni garantiza que nada se escriba fuera del worktree.**

**Si el sistema no puede aislar los comandos, no se ejecuta ninguno.** El arranque termina en `isolation-unavailable`, porque `ExecutionConsent` no autoriza a perder el aislamiento (ADR 0001 §D7).

| Sistema | Por defecto | Con permiso aparte |
|---|---|---|
| Linux con espacios de nombres de usuario | Aislado | No hace falta |
| Linux sin ellos, Windows y macOS | Se niega. Solo sirve revisiones sin comandos (archivos estáticos) | Ejecuta **sin** aislamiento |

El permiso va por receta y se pide después de mostrar el riesgo:

```ts
await provider.start({ ...request, unisolatedConsent: { scope: "run-unisolated", recipeHash, grantedAt, grantedBy: "user" } });
```

`session.info().isolation` dice `isolated`, `unisolated` o `not-needed` (`pending` hasta decidirlo). Una sesión `unisolated` no se debe presentar como demo aislada. Los builds hechos sin aislamiento se guardan en una carpeta aparte y solo se reutilizan con ese permiso.

| Protección | Aislado | Sin aislamiento |
|---|---|---|
| Red en build y servidor | Bloqueada por el núcleo; solo su propio loopback | **No bloqueada.** Solo variables de proxy, que un programa puede ignorar |
| Escribir en el checkout o en `.git` | Bloqueado (solo lectura) | **Posible** si el comando sale de su carpeta |
| `node_modules` del checkout | Ocultos | **Visibles** para la resolución de Node, porque el worktree está dentro del proyecto |
| Procesos que se desligan (`setsid`) | Terminan con la sesión | En macOS y Linux pueden sobrevivir. En Windows terminan con su comando (ver abajo) |
| Variables de entorno del equipo | Lista permitida y `HOME` vacío | Igual |

En Windows, cada comando corre dentro de un *Job Object* que crea PowerShell: al terminar, cancelarse o cerrarse ChipChop, Windows para todo lo que lanzó, también lo que quedó en segundo plano. Es limpieza, no aislamiento. Si una política del equipo impide usarlo, el registro avisa y lo que un comando deje en segundo plano al terminar puede seguir en marcha. Tampoco alcanza a lo que se lanza a través de otro servicio (WMI, el programador de tareas).

El aislamiento necesita `unshare` (util-linux) y uno de `ip`, `ifconfig`, `perl` o `python3`. Ubuntu 23.10 y posteriores pueden restringir estos espacios con AppArmor; se comprueba en cada arranque.

## Límites conocidos

- **`install` tiene red y ejecuta scripts de dependencias.** No es un entorno para código en el que no confías: los comandos corren con tu usuario y pueden leer los archivos que tú puedes leer, aunque `HOME` apunte a una carpeta vacía.
- `git worktree add` anota el worktree en `.git/worktrees` mientras dura la sesión. No cambian archivos, índice, ramas ni `HEAD`. ChipChop los registra de uno en uno y, si otro proceso está registrando el suyo en ese instante, lo reintenta.
- Los registros privados de npm no funcionan sin `passEnv`, porque no se lee `~/.npmrc`. `passEnv` solo llega a `install`.
- Un build que descarga algo falla. Hay que pasar esa descarga a `install`. Las fuentes en línea de Angular ya no se descargan: ver [W9-FRAMEWORKS.md](W9-FRAMEWORKS.md).
- No se inicializan submódulos. `SourceTree` no lista enlaces simbólicos ni submódulos y ve los punteros de Git LFS, no su contenido.
- Los builds guardados incluyen `node_modules` y no se borran solos. Se puede eliminar `.chipchop/cache/builds` sin sesiones abiertas.
- La ocultación de secretos en los registros reconoce formatos habituales y valores del entorno; no puede garantizar cualquier secreto que imprima el proyecto.
- La política de red de la página (`NetworkPolicy`) la aplica W3 en el navegador, no este módulo.
