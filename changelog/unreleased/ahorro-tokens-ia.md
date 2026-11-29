---
type: Changed
---
**«Generar con IA» gasta mucho menos:** un análisis estático del código (sin IA) detecta rutas, modales y llamadas de red de AngularJS (ngRoute, ui-router, `$uibModal`/`$mdDialog`/ngDialog, `$http`/`$resource`; Angular y React de forma básica) y genera él mismo las páginas, un flujo por página y el esqueleto de mocks. La IA recibe una lista cerrada de ficheros (sin `node_modules`, `bower_components`, vendor ni minificados) y solo completa lo que el código no ve. Flujos y mocks se omiten si no hacen falta, y una etapa no se repite si nada cambió (`--force` la fuerza; `ai plan` enseña qué haría).

**Topes de consumo:** pasos máximos por etapa (Claude), AI credits por etapa (Copilot) y por generación, y coste máximo; los límites y el contexto mínimo (sin instrucciones personalizadas ni MCP) solo se pasan a tu CLI si su ayuda los documenta. Se valida tras cada etapa, la reparación no se reintenta si no cambia nada (por defecto 1 intento), un error informado con exit 0 corta la generación y se avisa si la IA no modificó nada. Con Copilot el asistente propone el modelo más barato de tu lista real en todas las etapas.
