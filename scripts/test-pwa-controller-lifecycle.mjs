import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url), ts = require('typescript');
require.extensions['.ts'] = (m, f) => m._compile(ts.transpileModule(readFileSync(f, 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }, fileName: f,
}).outputText, f);
const { watchControllerReplacement } = require('../src/lib/pwa/controllerLifecycle.ts');
class Workers extends EventTarget {
  constructor(controller = null) { super(); this.controller = controller; }
  take(controller) { this.controller = controller; this.dispatchEvent(new Event('controllerchange')); }
}
test('initial claim preserves the active screen; the subsequent update still reloads once', () => {
  const sw = new Workers(); let reloads = 0;
  const dispose = watchControllerReplacement(sw, () => reloads++);
  const first = {}, update = {};
  sw.take(first); sw.take(first);
  assert.equal(reloads, 0);
  sw.take(update); sw.take(update); sw.take({});
  assert.equal(reloads, 1);
  dispose();
});
test('an already controlled document reloads only for a different worker', () => {
  const first = {}, sw = new Workers(first); let reloads = 0;
  const dispose = watchControllerReplacement(sw, () => reloads++);
  sw.take(first); assert.equal(reloads, 0);
  sw.take({}); assert.equal(reloads, 1);
  dispose();
});
test('controller loss is not an update and does not erase the last known controller', () => {
  const first = {}, sw = new Workers(first); let reloads = 0;
  const dispose = watchControllerReplacement(sw, () => reloads++);
  sw.take(null); sw.take(first); assert.equal(reloads, 0);
  sw.take(null); sw.take({}); assert.equal(reloads, 1);
  dispose();
});
test('effect cleanup and remount leave only the active subscription', () => {
  const sw = new Workers({}); let oldReloads = 0, activeReloads = 0;
  const stop = watchControllerReplacement(sw, () => oldReloads++);
  stop(); stop();
  const dispose = watchControllerReplacement(sw, () => activeReloads++);
  sw.take({}); assert.equal(oldReloads, 0); assert.equal(activeReloads, 1);
  dispose(); sw.take({}); assert.equal(activeReloads, 1);
});
