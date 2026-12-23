# AngularJS analyzer fixture (W1)

Synthetic source code, invented data. It is read by the parser, not run: there is no AngularJS here.

- `base/`: ui-router with an abstract layout without URL, nested states and typed parameters; controllers in
  arrays, `$inject` and a TypeScript class; a component with a `&` binding; `$uibModal` and an inline dialog;
  `$http` behind a wrapper, `$resource` and an endpoint built at runtime.
- `head/`: files that change over `base/`. It removes `/contacts/:id/history`, adds `/settings` and restyles.

Used by `packages/core/src/adapters/angularjs/angularjs-adapter.test.ts`.
