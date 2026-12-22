---
type: none
---
Motor v2 (reconducción, FR #12): `pipeline-v2.ts` es la única composición del motor v2 y une análisis (W1), ejecución por commit (W2), backend simulado (W3), exploración (puerto; W4 pendiente), snapshots y comparación (W5) y resolución de incógnitas solo bajo petición (W6). Pasos: `prepareRevision`, `openRevisionDemo`, `captureRevision`, `compareRevisions` y `resolveUnknowns`. Solo detrás de `engine: v2`; aún no lo usa ningún comando, así que no hay cambios visibles.
