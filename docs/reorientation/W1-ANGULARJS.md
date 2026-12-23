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
- El valor inicial de una propiedad de la vista solo se da por bueno si ninguna plantilla puede cambiarla (`ng-model` o una asignación). Si puede, la URL queda sin resolver.
- Un estado registrado sobre un objeto que no se puede seguir (archivos cargados en diferido) se reconoce por su forma: nombre, ruta y vista. Su evidencia es `medium`.
- Un estado de ui-router exportado en un archivo es una ruta solo si otro lo registra. Se siguen `import`, `require`, reexportaciones, objetos y listas con `forEach`, y la evidencia apunta al archivo que lo define. Si lo registrado no se puede leer, o falta parte de una lista, hay una `Unknown`.
- Una plantilla que se incluye a sí misma se analiza una vez y se avisa con `recursive-template`.
- El prefijo de las direcciones (`#!` o `#`), si el código no lo fija, depende de la versión de AngularJS que se instala: la del lockfile o, sin él, la más alta que admite el rango (`^1.5.0` instala la 1.8).
- Un parámetro de varios segmentos conserva su marca (`/files/:rest*`). Si además es opcional (`:rest*?`), solo lo dice `params`.
- Dos estados de ui-router con la misma URL son una sola ruta, porque `routeId` depende solo del patrón.
- Una petición hecha fuera de un servicio registrado se agrupa en un servicio `<componente>:$http`.
- `destructive` es verdadero si la acción alcanza una petición que cambia datos (salvo sesión o búsqueda) o, con destino desconocido, si su nombre indica borrado.
- La receta de arranque se devuelve solo si no hay duda. Si no, es `null` y decide la persona.
- Se leen todos los `*.config.js` salvo los de herramientas conocidas (`karma.conf.js`, `webpack.prod.js`…). Las carpetas `build`, `dist`, `docs`, `vendor` y las de pruebas no se leen.

## Receta con servidor propio

El puerto lo elige el runtime (W2), así que `serve.url` es siempre `http://localhost:{port}`. El servidor lo recibe de una de estas formas:

- **Servidores conocidos** (`http-server`, `live-server`, `webpack-dev-server`, `webpack serve`, `vite`): el comando es el del script con `{port}` en lugar de su puerto, ejecutado con `npx --no-install`.
- **`node servidor.js`**: por la variable `PORT`, si el archivo la lee.

Con cualquier otro script (varios comandos, `gulp serve`, puerto fijo en el código, `prestart`…) la receta es `null` y `analyze` emite `serve-port-not-configurable` con el motivo.

`angularjs-adapter.e2e.ts` compara el inventario de la demo AngularJS con la app abierta en Chromium: recorre todas sus rutas, ejecuta todas sus acciones y comprueba destinos, diálogos y peticiones.

`w2-integration.test.ts` arranca dos commits a la vez con `GitRuntimeProvider`. Se omite mientras `src/runtime` no esté en la rama.

## Caché y privacidad

La caché guarda textos del código de la app en `.chipchop/cache`, así que debe tratarse como el propio código:

- El archivo se crea con modo `0600`. En Windows ese modo no tiene efecto y se aplican los permisos de la carpeta.
- Antes de guardar se quitan los valores con nombre de credencial, las credenciales de las URL, los textos con forma de clave o token y los párrafos largos. **Es un filtro por nombre y por forma: no garantiza que no quede ningún secreto.** El `.gitignore` tampoco es una protección.
- El archivo lleva una suma de comprobación. Si no coincide, se descarta entero y se vuelve a analizar.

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

### Validación con aplicaciones públicas

- [Conduit AngularJS](https://github.com/gothinkster/angularjs-realworld-example-app/tree/08755ca543e13cb26bc7086d0596ad58567a6f78). Las llamadas a una dependencia HTTP guardada en el constructor conservan su método, URL y evidencia. Una constante AngularJS registrada a partir de un objeto importado aporta la URL base. Si método o URL se escriben en un objeto de configuración después de crearlo, el análisis deja la parte afectada como incógnita. El inventario no supone cuál de las ramas se ejecutó ni genera respuestas sin contrato.
- [TodoMVC AngularJS + RequireJS](https://github.com/tastejs/todomvc/tree/ff43b02e59dfa604386bb382034b2cd07c2bcd8a/examples/angularjs_require). El adaptador enlaza dependencias literales de callbacks `require([...], fn)` con el valor devuelto por fábricas anónimas `define([...], fn)`. Admite el patrón de entrada y archivos locales de este ejemplo. La resolución estática no interpreta plugins, configuración dinámica de RequireJS ni alias arbitrarios.
- [AngularJS PhoneCat](https://github.com/angular/angular-phonecat/tree/ef6f6eb672ded472b4e442d598f5df40d0e0642c). Si la receta sirve directamente los archivos de la revisión sin comandos, un GET del propio origen que coincide con recursos versionados se registra como recurso estático. La política en ejecución sigue exigiendo que W2 confirme la URL exacta. Los nombres inexistentes y las llamadas a otro origen pueden seguir bloqueándose y generar incógnitas. Esto evita pedir un fixture para los JSON de listado y detalle de PhoneCat.
- [App de ejemplo de ui-router](https://github.com/ui-router/sample-app-angularjs/tree/1c89cebc1e713f317ffd108dea2735c165568bd3). Define sus estados en archivos `*.states.js` y los registra desde los módulos con `$uiRouter.stateRegistry`. El inventario da sus 12 rutas, incluidas las de los módulos cargados en diferido, y la ruta por defecto. Quedan como incógnita los enlaces relativos (`ui-sref=".new"`, `ui-sref="^"`), porque dependen del estado desde el que se pulsan.
