# Validación de cambios de navegación en Agenda QA

Comparación de `main` (`5ea4f42`) con `nav-changed` (`144c658`) usando Git, W1–W5 y Chromium reales, sin flujos grabados. Referencia anterior al cambio: `7f4c0a3` de `reorientation/integration`. Véase la [validación independiente de la FR #12](https://github.com/ElMaxter99/chip-chop/issues/12#issuecomment-7946994504).

| Medición | Antes | Después |
|---|---:|---:|
| Rutas verificadas por rama | 7/7 | 7/7 |
| Vistas verificadas por rama | 9/9 | 9/9 |
| Capturas idénticas | 9 | 9 |
| Transiciones ejecutadas por rama | 14/17 | 20/24 |
| Transiciones solo estáticas por rama | 3 | 4 |
| Transiciones con otro destino | 0 | 2 |
| Llamadas a IA por rama | 0 | 0 |
| Captura de base / head | 13,5 s / 14,4 s | 32,2 s / 32,7 s |

La captura final coincidió con otras pruebas en la misma máquina. Los tiempos describen esas ejecuciones y no constituyen un benchmark. El aumento del denominador incluye pasos de formulario ejecutados y acciones estáticas antes ausentes del grafo. Los informes mantienen visibles las cuatro transiciones sin verificar.

Tras el submit, la ficha es el destino observado en `main` y el listado en `nav-changed`, tanto para alta como para edición. El JSON recoge los cambios en `transitions.changed` (`tr_0ca601ba0b42ec88` y `tr_6c603a2f8a0b118b`). La telemetría sigue bloqueada en la red y queda degradada en la captura porque no impidió verificar las vistas.

Para reproducir la regresión desde el checkout:

```sh
npm install --prefix examples/angularjs-demo
npx playwright install chromium
npm run build --workspace chip-chop
node --test --test-name-pattern='automatic exploration detects|imported AngularJS' packages/core/dist/pipeline-v2.e2e.js
```

El segundo caso importa una aplicación AngularJS sin fixtures de usuario. La respuesta compatible con el OpenAPI versionado se refleja en el DOM en Chromium. Una segunda llamada, sin contrato de respuesta, queda como incógnita. La inferencia de contratos desde DTO, consumidores o tipos ajenos al inventario queda como propuesta para una PR independiente.
