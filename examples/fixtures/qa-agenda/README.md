# qa-agenda

App AngularJS 1.8 + ui-router inventada para probar el motor v2 de ChipChop (W8). Se compila y se ejecuta de verdad; el backend siempre es simulado. Todos los datos son ficticios y `npm test` lo comprueba.

| Carpeta o archivo | Qué es |
|---|---|
| `base/` | La app, su receta y sus escenarios (`.chipchop/fixtures/*.fixtures.json`, contrato `FixtureSet`) |
| `revisions/<nombre>/changes.json` | Lo que cambia cada revisión: sustituciones exactas, borrados y archivos nuevos en `files/` |
| `expected.json` | La verdad esperada de cada revisión, escrita a mano a partir del código |
| `flows.json` | Flujos grabados (`RecordedFlow`) |

| Revisión | Cambio | Resultado esperado |
|---|---|---|
| `css` | Una regla de la lista de contactos | Mismos estados y accesibilidad; solo cambian píxeles de `/contacts` |
| `route-added` | Nueva ruta `/settings` | Un estado añadido |
| `route-removed` | Desaparece `/reports` | Un estado retirado |
| `nav-changed` | Al guardar se vuelve a la lista | Mismos estados, otro destino |
| `broken-build` | El build nombra un archivo que no existe | `build-failed`, sin snapshot |
| `hanging-build` | El build no termina | Se cancela y no queda nada en marcha |

Escenarios: `default` (tres contactos), `empty` (ninguno), `server-error` (la lista responde 500), `missing-endpoint` (sin mock de informes) y `anonymous` (sin sesión y con login rechazado).

La app incluye a propósito un estado abstracto con plantilla inline, vistas anidadas, parámetros, un módulo en diferido (`app.stats.**`), un endpoint que solo se conoce al ejecutar (`/api/reports/` + tipo), llamadas a terceros (`example.com`) y un WebSocket. Estas dos últimas deben quedar bloqueadas.

## Uso

La app se sirve de dos maneras: con el servidor estático de ChipChop (`qaRecipe`) o con su propio `server.mjs` (`qaCommandRecipe`), que además responde a todo `/api/` para comprobar que nadie llega a ese backend.

`packages/core/src/qa/fixture.ts` monta un repositorio git temporal con una rama por revisión y siempre los mismos commits. AngularJS y ui-router no se guardan aquí: se copian de npm (`npm install --prefix examples/angularjs-demo`) a `vendor/` dentro de ese repositorio, así el build no necesita red, instalación ni variables del equipo.

```ts
// W1: el adaptador encuentra lo que dice expected.json en las siete revisiones
adapterConformance(() => new AngularJsAdapter(), qaAdapterCases());
// Integración: toda la suite con los módulos reales
v2Acceptance("engine v2", () => ({
  runtime, mocks, policy: (staticFiles) => demoNetworkPolicy({ staticFiles }), explorer, store, comparator, comparesPixels: true, aiCalls,
}));
```

Al cambiar un escenario hay que recalcular `contractHash` y `fixtureHash` con `fixtureHashes` (`contracts/ids.ts`); la prueba falla y muestra los valores correctos.
