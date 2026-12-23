import { keyName, type Node } from "../angularjs/parse.js";
import { runtime } from "../angularjs/symbols.js";
import { clientRequests, functionsIn, joinUrl, type EffectKnowledge, type Request } from "../spa/effects.js";
import { any, ext, NOTHING, optionsOf, record, type Env, type FnValue, type Interpreter, type Knowledge, type Value } from "../spa/values.js";

const ROUTER = /^react-router(-dom|-native)?$|^react-router\/dom$/;
export const isRouter = (pkg: string): boolean => ROUTER.test(pkg);
export const externalName = (v: Value): { pkg: string; name: string } | undefined => (v.t === "ext" && v.path.length ? { pkg: v.pkg, name: v.path.at(-1)! } : undefined);

/** Hooks and wrappers that give back what they receive. */
const SAME = new Set(["useCallback", "useEffectEvent", "memo", "forwardRef", "observer", "startTransition", "useDeferredValue", "useRef"]);
/** Members of the result of a hook that run the functions it was given. */
const RUNNERS = /^(mutate|mutateAsync|refetch|execute|executeAsync|trigger|run|runAsync|submit|handleSubmit|fetchNextPage|fetchPreviousPage|dispatch|unwrap)$/;

export interface ReactContext {
  /** Address of the route that is being drawn: `useRouteMatch().path`. */
  path(): string;
  /** Value that the closest provider in the code gives to a context. */
  provided(context: Value): Value | undefined;
  environment(name: string): Value | undefined;
}

export function reactKnowledge(js: () => Interpreter, context: ReactContext): Knowledge {
  return {
    // `lazyWithRetry(() => import("./Page"))`: whatever it does to load it, it is that page.
    own: (_callee, args, node, env) => (args[0]?.t === "fn" && loads(args[0].node) ? { t: "res", callee: ext("react", "lazy"), args, node, env } : undefined),
    environment: (name) => context.environment(name),
    call(callee, args, node, env) {
      const name = externalName(callee);
      if (name?.name === "createClass" && name.pkg === "react" || callee.t === "ext" && callee.pkg === "create-react-class") return createdClass(node, env);
      if (name && isRouter(name.pkg)) {
        if (name.name === "useRouteMatch") return record({ path: { t: "sym", sym: { k: "str", v: context.path() } }, url: { t: "sym", sym: { k: "str", v: context.path() } } }, true);
        if (name.name === "createRoutesFromElements" || name.name === "createRoutesFromChildren") return args[0];
        if (name.name === "generatePath") return args[0]?.t === "sym" ? args[0] : undefined;
        if (name.name === "withRouter") return args[0];
      }
      if (name && SAME.has(name.name)) return name.name === "useRef" ? record({ current: any("current") }, true) : args[0];
      if (name?.name === "useMemo" && args[0]?.t === "fn") return js().returned(args[0], [], env.level);
      if ((name?.name === "useContext" || name?.name === "use" || name?.name === "useContextSelector") && args[0]) {
        const value = context.provided(args[0]);
        return value && args[1]?.t === "fn" ? js().returned(args[1], [value], env.level) : value;
      }
      if (name?.name === "useState" || name?.name === "useReducer") return { t: "arr", items: [any("state"), any("set")], open: false };
      // Zustand: `const useStore = create((set) => ({ save }))`, `useStore((s) => s.save)`.
      const store = callee.t === "res" ? storeState(js(), callee, env) : callee.t === "mem" && callee.name === "getState" && callee.base.t === "res" ? storeState(js(), callee.base, env) : undefined;
      if (store) return args[0]?.t === "fn" ? js().returned(args[0], [store], env.level) : store;
      return undefined;
    },
  };
}

const created = new WeakMap<Node, Node>();

/** `React.createClass({ render() { ... } })`, of React 15 and older, read as the class it would be today. */
function createdClass(call: Node, env: Env): Value | undefined {
  const config = (call.arguments as Node[])[0];
  if (config?.type !== "ObjectExpression") return undefined;
  let node = created.get(config);
  if (!node) {
    const body = (config.properties as Node[]).filter((p) => p.type === "Property").map((p) => {
      const method = /Function/.test((p.value as Node).type);
      return { ...p, type: method ? "MethodDefinition" : "PropertyDefinition", static: false, ...(method ? { kind: "method" } : {}) } as Node;
    });
    node = { ...config, type: "ClassExpression", superClass: null, body: { ...config, type: "ClassBody", body } } as unknown as Node;
    created.set(config, node);
  }
  return { t: "class", node, env };
}

/** `() => import("./Page")`, `() => import("./Page").then((m) => ({ default: m.Page }))` */
function loads(fn: Node): boolean {
  let at = fn.body as Node | undefined;
  while (at?.type === "CallExpression" && at.callee.type === "MemberExpression") at = at.callee.object as Node;
  return at?.type === "ImportExpression";
}

function storeState(js: Interpreter, store: Value & { t: "res" }, env: Env): Value | undefined {
  // `create()(fn)`, `create(devtools(persist(fn, ...)))`
  const inner = store.callee.t === "res" ? externalName(store.callee.callee) : externalName(store.callee);
  if (!inner || inner.pkg !== "zustand") return undefined;
  let arg: Value | undefined = store.args[0];
  while (arg?.t === "res") arg = arg.args[0];
  return arg?.t === "fn" ? js.returned(arg, [], env.level) : undefined;
}

export interface EffectContext {
  axiosBase?: Value;
}

export function reactEffects(js: () => Interpreter, context: EffectContext): EffectKnowledge {
  return {
    requests(callee, args) {
      const query = rtkQuery(js(), callee, args);
      if (query) return query;
      return clientRequests(js(), callee, args, context);
    },
    effect(callee, args, at, push) {
      const go = (value: Value | undefined): true => {
        for (const v of optionsOf(value ?? NOTHING)) {
          // `navigate(-1)` goes back in the history: there is no address to follow.
          const text = js().fixed(v);
          if (text !== undefined && /^-?\d+$/.test(text)) continue;
          const pathname = v.t === "obj" ? v.props.get("pathname")?.() ?? v.props.get("to")?.() ?? any("url") : v;
          if (pathname.t === "const") continue;
          push({ kind: "nav", target: js().sym(pathname), at });
        }
        return true;
      };
      if (callee.t === "res") {
        const hook = externalName(callee.callee);
        if (hook && isRouter(hook.pkg) && hook.name === "useNavigate") return go(args[0]);
      }
      const method = callee.t === "mem" ? callee.name : callee.t === "any" ? callee.name : undefined;
      const base = callee.t === "mem" ? callee.base : callee.t === "any" ? callee.from : undefined;
      if (method && base && /^(push|replace|navigate)$/.test(method)) {
        const hook = base.t === "res" ? externalName(base.callee) : undefined;
        const isHistory = hook && (/^(useHistory|createBrowserHistory|createHashHistory)$/.test(hook.name) || (isRouter(hook.pkg) && /^create\w*Router$/.test(hook.name)));
        // `props.history.push("/x")`
        if (isHistory || (base.t === "any" && base.name === "history")) return go(args[0]);
      }
      const name = externalName(callee);
      if (name && (isRouter(name.pkg) && name.name === "redirect" || /^(connected-react-router|react-router-redux|redux-first-history)$/.test(name.pkg) && /^(push|replace)$/.test(name.name))) return go(args[0]);
      return undefined;
    },
    runs(callee) {
      // `const load = createAsyncThunk("x", fn)`, `const [run] = useAsync(fn)`, `const { mutate } = useMutation({ mutationFn })`.
      const direct = callee.t === "res" ? callee : callee.t === "mem" && callee.base.t === "res" && (RUNNERS.test(callee.name) || /^\d$/.test(callee.name)) ? callee.base : undefined;
      if (!direct) return undefined;
      const out: FnValue[] = direct.args.flatMap((a) => functionsIn(a));
      return out;
    },
  };
}

/** RTK Query: the generated hook `useGetUsersQuery` asks for the endpoint `getUsers`. */
function rtkQuery(js: Interpreter, callee: Value, args: Value[]): Request[] | undefined {
  if (callee.t !== "mem" || callee.base.t !== "res") return undefined;
  // `const [addTag] = useAddTagMutation()`: the request is made by what the hook gives.
  const trigger = callee.name === "0";
  if (trigger && callee.base.callee.t === "mem") callee = callee.base.callee;
  if (callee.t !== "mem" || callee.base.t !== "res") return undefined;
  const api = callee.base;
  const [, lazy, hook, kind] = /^use(Lazy)?(\w+?)(Query|Mutation)$/.exec(callee.name) ?? [];
  if (!hook || !kind) return undefined;
  const configs: Value[] = [];
  let base: Value | undefined;
  // `api.injectEndpoints({ endpoints })` adds to the one created somewhere else.
  for (let at: Value = api, i = 0; at.t === "res" && i < 8; i++) {
    const name = at.callee.t === "mem" ? at.callee.name : externalName(at.callee)?.name;
    if (name !== "createApi" && name !== "injectEndpoints" && name !== "enhanceEndpoints") return undefined;
    if (i === 0 && trigger !== !!(lazy || kind === "Mutation")) return trigger ? undefined : [];
    if (at.args[0]) configs.push(at.args[0]);
    if (name === "createApi") {
      base = at.args[0]?.t === "obj" ? at.args[0].props.get("baseQuery")?.() : undefined;
      break;
    }
    at = at.callee.t === "mem" ? at.callee.base : NOTHING;
  }
  const id = hook[0]!.toLowerCase() + hook.slice(1);
  const builder = any("builder");
  for (const config of configs) {
    const endpoints = config.t === "obj" ? config.props.get("endpoints")?.() : undefined;
    const table = endpoints?.t === "fn" ? js.returned(endpoints, [builder]) : endpoints;
    const endpoint = table?.t === "obj" ? table.props.get(id) : undefined;
    if (!endpoint || endpoints?.t !== "fn") continue;
    const definition = definitionOf(endpoints, id);
    const query = definition && js.evaluate(definition.node, definition.env(js));
    if (query?.t !== "fn") return undefined;
    const answer = js.returned(query, args, undefined, false);
    const baseUrl = base?.t === "res" && base.args[0]?.t === "obj" ? base.args[0].props.get("baseUrl")?.() : undefined;
    return optionsOf(answer).map((a) => {
      const prop = (name: string): Value | undefined => (a.t === "obj" ? a.props.get(name)?.() : undefined);
      const method = prop("method");
      const url = a.t === "obj" ? prop("url") ?? any("url") : a;
      return { method: method ? js.sym(method) : a.t === "any" ? runtime("method") : { k: "str", v: "GET" }, url: joinUrl(js, baseUrl, url) };
    });
  }
  return undefined;
}

/** `getUsers: build.query({ query: ... })`: the builder is not a value, so its argument is read where it is written. */
function definitionOf(endpoints: FnValue, id: string): { node: Node; env: (js: Interpreter) => Env } | undefined {
  let found: Node | undefined;
  const visit = (n: Node): void => {
    if (found) return;
    if (n.type === "Property" && keyName(n) === id && n.value?.type === "CallExpression") {
      const config = (n.value.arguments as Node[])[0];
      const query = config?.type === "ObjectExpression" ? (config.properties as Node[]).find((p) => keyName(p) === "query") : undefined;
      found = query?.value as Node | undefined;
      return;
    }
    for (const key of ["body", "properties", "argument", "expression"]) {
      const value = n[key] as Node | Node[] | undefined;
      for (const c of Array.isArray(value) ? value : value ? [value] : []) if (c?.type) visit(c);
    }
  };
  visit(endpoints.node);
  return found && { node: found, env: (js) => js.callEnv(endpoints, []) };
}
