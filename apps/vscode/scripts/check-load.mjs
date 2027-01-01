#!/usr/bin/env node
/**
 * Load the built extension bundle with a stub `vscode` module and check that it
 * exports `activate` and `deactivate`.
 *
 * Editors still ship a Node 20 extension host, while the build and test tools
 * need Node 22. CI builds on Node 22 and runs this script on Node 20, so a
 * dependency or bundle change that Node 20 cannot load fails before release.
 */

import Module, { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const bundle = fileURLToPath(new URL('../out/extension.js', import.meta.url));

// Stands in for any part of the editor API touched while the bundle loads:
// it can be read, called, constructed and extended.
const anything = new Proxy(function () {}, {
  get(target, property) {
    if (property === 'prototype') return target.prototype;
    if (property === Symbol.toPrimitive) return () => '';
    if (property === 'then') return undefined;
    return anything;
  },
  apply: () => anything,
  construct: () => ({}),
});
// The bundler copies the module's own properties and keeps its prototype, so
// the stub has to sit on the prototype chain.
const vscodeStub = Object.create(anything);

const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  return request === 'vscode' ? vscodeStub : originalLoad.call(this, request, ...rest);
};

const extension = createRequire(import.meta.url)(bundle);

const missing = ['activate', 'deactivate'].filter((name) => typeof extension[name] !== 'function');
if (missing.length > 0) {
  console.error(`out/extension.js does not export a function named: ${missing.join(', ')}`);
  process.exit(1);
}
console.log(`out/extension.js loads on Node ${process.versions.node} and exports activate and deactivate.`);
// Modules may leave timers or handles open; do not wait for them.
process.exit(0);
