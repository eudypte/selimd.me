// Moving onto a photo with the keyboard centers it in the viewer; text links
// keep the browser's minimal focus scroll. Runs js/app.js against a stub DOM.
// No test framework: run with `node test/photo-focus.test.mjs`.

import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

function element() {
  return {
    textContent: "",
    innerHTML: "",
    hidden: true,
    dataset: {},
    classList: { toggle() {}, add() {}, contains: () => false },
    addEventListener() {},
    appendChild() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: () => false,
  };
}
const calls = [];
function link(name, photo) {
  return {
    ...element(),
    classList: { contains: (c) => photo && c === "viewer-photo" },
    focus: (opts) => calls.push([name, "focus", JSON.stringify(opts)]),
    scrollIntoView: (opts) => calls.push([name, "scrollIntoView", JSON.stringify(opts)]),
  };
}
const links = [link("text", false), link("photo", true)];
const elements = new Map();
const context = vm.createContext({
  document: {
    getElementById: (id) => elements.get(id) ?? elements.set(id, element()).get(id),
    addEventListener() {},
    body: element(),
    documentElement: element(),
    createElement: element,
  },
  window: { addEventListener() {} },
  location: { hash: "" },
  localStorage: { getItem: () => null, setItem() {} },
  FS: { name: "", type: "dir", children: [] },
  fetch: () => new Promise(() => {}),
  setInterval: () => 0,
  clearInterval() {},
});
vm.runInContext(read("js/music.js"), context);
vm.runInContext(read("js/app.js"), context);
elements.get("viewer-content").querySelectorAll = () => links;

vm.runInContext("focusLink(1)", context);
assert.deepEqual(calls, [
  ["photo", "focus", '{"preventScroll":true}'],
  ["photo", "scrollIntoView", '{"block":"center"}'],
]);

calls.length = 0;
vm.runInContext("focusLink(0)", context);
assert.deepEqual(calls, [["text", "focus", undefined]]);

console.log("ok - keyboard focus centers photos and leaves text links alone");
