---
type: none
---
Motor v2 (reconducción, FR #12): `pipeline-v2.ts` compone análisis (W1), ejecución por commit (W2), backend simulado (W3), exploración (puerto; W4 pendiente) y snapshots y comparación (W5) en cuatro pasos (`prepareRevision`, `openRevisionDemo`, `captureRevision`, `compareRevisions`). Solo detrás de `engine: v2`; aún no lo usa ningún comando, así que no hay cambios visibles.
