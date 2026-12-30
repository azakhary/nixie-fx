import { expect, test } from "vitest";
import { validateComponentScript } from "../../engine/componentScript";
import { prepareComponentVM } from "./vm";

const script = (body: string) => `export function sample(ctx,out){ ${body} }`;

test("script validation never executes project code, requires a self-contained sync export", () => {
  validateComponentScript("throw 'inert'; export function sample(){}");
  for (const invalid of [
    "export default function sample(){}",
    "export async function sample(){}",
    "export function *sample(){}",
    "import 'abc'; export function sample(){}",
    script("import('abc')"),
    script("const f = async x => x"),
    script("const re = /foo/"),
    script("/*" + "x".repeat(130 * 1024) + "*/"),
  ])
    expect(() => validateComponentScript(invalid)).toThrow();
});

test("synchronous component samples start clean and cannot reach host services", async () => {
  const vm = await prepareComponentVM({
    "pose.mjs":
      "let calls = 0; " +
      script(`
      if (typeof process !== "undefined" || typeof document !== "undefined" ||
          typeof fetch !== "undefined" || typeof Date !== "undefined" ||
          typeof eval !== "undefined" || typeof Math.random !== "undefined" ||
          typeof Function !== "undefined" || (() => {}).constructor !== undefined) throw Error("ambient API")
      out.param("age",ctx.time)
      out.local(ctx.slot,{"rotation.z": ++calls})
      out.request("light",[0,1,0])
    `),
    "invalid.mjs": "// missing sample",
    "pollute.mjs": script("globalThis.count = 1"),
    "proto.mjs": script("Array.prototype.hidden = 1"),
    "loop.mjs": script("while(true){}"),
    "memory.mjs": script("if(ctx.large) 'x'.repeat(12 * 1024 * 1024)"),
    "limit.mjs": script("for (let i=0;i<65;i++) out.param('age',i)"),
    "throw.mjs": script("throw Error('bad channel')"),
    "stack.mjs": script("sample(ctx,out)"),
  });
  try {
    expect([...vm.errors.keys()]).toEqual(["invalid.mjs"]);
    for (const time of [1, 0.3, 1])
      expect(vm.sample("pose.mjs", { time, slot: "a" })).toEqual([
        { op: "param", name: "age", value: time },
        { op: "local", slot: "a", patch: { "rotation.z": 1 } },
        { op: "request", kind: "light", data: [0, 1, 0] },
      ]);
    expect(() => vm.sample("pollute.mjs", {})).toThrow();
    expect(() => vm.sample("proto.mjs", {})).toThrow();
    expect(() => vm.sample("invalid.mjs", {})).toThrow(/sample/);
    expect(() => vm.sample("loop.mjs", {})).toThrow(/budget/);
    expect(() => vm.sample("memory.mjs", { large: true })).toThrow(/memory/);
    expect(vm.sample("memory.mjs", {})).toEqual([]);
    expect(() => vm.sample("limit.mjs", {})).toThrow(/command limit/);
    expect(() => vm.sample("throw.mjs", {})).toThrow(/bad channel/);
    expect(() => vm.sample("stack.mjs", {})).toThrow();
    expect(vm.sample("pose.mjs", { time: 1, slot: "a" })).toHaveLength(3);
  } finally {
    vm.dispose();
  }
  vm.dispose();
  expect(() => vm.sample("pose.mjs", {})).toThrow(/Missing/);
});
