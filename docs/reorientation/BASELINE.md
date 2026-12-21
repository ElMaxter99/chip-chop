# Reconducción · baseline y medición

Qué se ha medido de verdad, qué no y cómo medirlo. Regla: **ningún número sin medir**. Los formatos son los del contrato `RunMetrics` (`packages/schemas/contracts/v1/run-metrics.schema.json`), donde cada valor es `measured`, `not-reported` o `not-measured`.

## 1. Medido en W0

Análisis estático legacy (`scanApp`, sin IA) sobre los ejemplos del repositorio, 5 repeticiones, Linux, Node 22, ChipChop 0.4.19. Datos completos: [baseline/legacy-static-scan.json](baseline/legacy-static-scan.json). Se regenera con:

```bash
npm run build
npm run baseline:legacy -- --repeat 5 --out docs/reorientation/baseline/legacy-static-scan.json \
  examples/angularjs-demo/base examples/angularjs-demo/feature examples/angular-demo examples/react-demo examples/static-demo
```

| Proyecto | Rutas | Endpoints (sin resolver) | Pendientes para la IA | Tiempo por análisis |
|---|---|---|---|---|
| `examples/angularjs-demo/base` | 3 | 3 (0) | 0 | 0–3 ms |
| `examples/angularjs-demo/feature` | 3 | 5 (0) | 0 | 0–1 ms |
| `examples/angular-demo` | 0 | 0 | 1 | 0 ms |
| `examples/react-demo` | 0 | 0 | 1 | 0–1 ms |
| `examples/static-demo` | 0 | 0 | 3 | 0–2 ms |

Lectura: en proyectos pequeños el análisis estático cuesta milisegundos; lo caro del flujo actual no está ahí. El escáner por expresiones regulares no encuentra rutas en los ejemplos de Angular y React, y lo deja como pendiente para la IA. Es el hueco que cubren W1 (AngularJS por AST) y W9.

## 2. No medido todavía (y por qué)

| Métrica | Estado | Quién y cómo |
|---|---|---|
| Tiempo, llamadas, tokens y coste de las etapas de IA legacy (discover, flows, mocks, repair) | `not-measured` | W8, en local con un CLI de IA autenticado y la app real del propietario: `usageFromLegacy` sobre `.chipchop/ai-usage.jsonl`. Aquí no hay CLI de IA autenticado. |
| Install, build, arranque y captura por fase | `not-measured` | W2/W8 con `createMetricsRecorder().phase(...)`. La suite e2e da tiempos totales por prueba, no por fase. |
| Cobertura de vistas en la app AngularJS real | `not-measured` | W8, tras W4. No se sube el código ni capturas sin anonimizar. |
| Coste en dólares de Codex | `not-reported` | El CLI no lo informa; se queda así. |

## 3. Cómo se registra a partir de ahora

- Cada ejecución (legacy o v2) añade una línea `RunMetrics` a `.chipchop/metrics/runs.jsonl` (`appendRunMetrics`).
- Las fases reutilizadas (build, inventario, snapshot, resolución en caché) llevan `reused: true`.
- Las comparaciones de ahorro solo se publican con dos mediciones del mismo proyecto y entorno (antes y después).
