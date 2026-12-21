# Resolución puntual de incógnitas (W6)

IA opcional para una `Unknown` concreta. Ningún módulo del flujo normal lo importa.

```ts
import { CliResolver, ResolutionSession, ResolutionStore, createTask } from "./resolver/index.js";

const task = await createTask(unknown, tree); // null: esa categoría solo se resuelve a mano
const resolver = await CliResolver.create({ config: { type: "claude" }, model }); // solo ejecuta la ayuda del CLI
// Enseña resolver.notes y resolver.capabilities antes de pedir el consentimiento.
const session = new ResolutionSession({ resolver, store: new ResolutionStore(projectDir), consent, acceptSoftBudget: true });
const [result] = await session.run([task], { signal, authorized: [] });
```

- **Resultado:** `outcome` si se resolvió o se intentó; `skipped` si una regla lo impidió sin llamar. En ambos casos queda la vía manual: `session.resolveManually(task, output)`. `session.reject(task)` descarta una respuesta y la saca de la caché.
- **Reintentos:** una pregunta con la misma evidencia no se repite salvo que su id esté en `authorized`. Los intentos se guardan en `cache/unknowns.jsonl`, así que la regla también vale tras reiniciar.
- **Límites:** `consent.maxCalls` cuenta todas las llamadas de la sesión, reparaciones incluidas. `budget.timeoutMs` cubre la tarea entera. Con un límite en dólares las tareas van de una en una.
- **Contexto:** el CLI se ejecuta en una carpeta vacía, sin herramientas y con el prompt por stdin. Si la versión instalada no puede quitar las herramientas, `create` lanza `ResolverUnavailableError`. Antes de enviar se borran credenciales y correos que se reconocen por su forma; no es una garantía.
- **Una respuesta aceptada solo cumple el esquema.** Lleva `origin: "ai"` y quien la integre debe tratarla como no verificada.
