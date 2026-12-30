import variant from "@jitl/quickjs-singlefile-browser-release-sync";
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSHandle,
  type QuickJSWASMModule,
} from "quickjs-emscripten-core";
import { componentFunctionBody } from "../../engine/componentScript";

export type ComponentCommand =
  | { op: "local"; slot: string; patch: Record<string, number> }
  | { op: "param"; name: string; value: number | number[] }
  | { op: "request"; kind: string; data: number[] };

export interface ComponentVM {
  readonly errors: ReadonlyMap<string, Error>;
  sample(path: string, ctx: unknown): ComponentCommand[];
  dispose(): void;
}

// Only the trusted host uses QuickJS's compiler. There is no module loader,
// job pump, host callback, timer, DOM, network or file API in a component.
// Freeze every reachable intrinsic once and create a fresh lexical scope for
// every sample. An assignment to shared state must fail rather than survive a seek.
const BOOT = `
(() => {
  "use strict"
  delete Math.random
  Object.defineProperty(Function.prototype,"constructor",{value:undefined})
  delete globalThis.eval
  delete globalThis.Function
  delete globalThis.BigInt
  delete Symbol.for
  delete Symbol.keyFor
  const freeze = (v) => {
    if (!v || (typeof v !== "object" && typeof v !== "function") || Object.isFrozen(v)) return v
    Object.freeze(v)
    freeze(Object.getPrototypeOf(v))
    for (const key of Reflect.ownKeys(v)) {
      const descriptor = Object.getOwnPropertyDescriptor(v, key)
      freeze(descriptor.value)
      freeze(descriptor.get)
      freeze(descriptor.set)
    }
    return v
  }
  freeze(Object.getPrototypeOf([].values()))
  freeze(Object.getPrototypeOf(""[Symbol.iterator]()))
  freeze(globalThis)
  return (make, input) => {
    const commands = []
    const send = cmd => {
      if (commands.length >= 64) throw new Error("Component command limit exceeded")
      commands.push(cmd)
    }
    const out = Object.freeze({
      local(slot, patch) { send([0,slot,patch]) },
      param(name, value) { send([1,name,value]) },
      request(kind, data) { send([2,kind,data]) },
    })
    try {
      make()(JSON.parse(input), out)
      const json = JSON.stringify(commands)
      if (json.length > 65536) throw new Error("Component output limit exceeded")
      return json
    } catch (error) {
      return "!" + (String(error) + "\\n" + (error?.stack || "")).slice(0, 800)
    }
  }
})()
`;

// Use compact tuples only on the private VM boundary. The driver still
// validates each decoded write and request before committing the batch.
type EncodedCommand =
  | [0, string, Record<string, number>]
  | [1, string, number | number[]]
  | [2, string, number[]];

function decodeCommands(output: string): ComponentCommand[] {
  const rows = JSON.parse(output) as EncodedCommand[];
  return rows.map(([op, name, value]): ComponentCommand => {
    switch (op) {
      case 0:
        return { op: "local", slot: name, patch: value };
      case 1:
        return { op: "param", name, value };
      case 2:
        return { op: "request", kind: name, data: value };
      default:
        throw new Error("Unexpected component command");
    }
  });
}

const MAX_INPUT = 256 * 1024;
const MAX_SCRIPTS = 64;

function compile(module: QuickJSWASMModule, path: string, source: string) {
  const body = componentFunctionBody(source);
  const rt = module.newRuntime();
  rt.setMemoryLimit(8 * 1024 * 1024);
  rt.setMaxStackSize(256 * 1024);
  let remaining = 128;
  // Interrupts are polled by QuickJS after a bounded amount of guest work.
  // Wall time would count OS scheduling or background-tab suspension as work.
  rt.setInterruptHandler(() => --remaining <= 0);
  const vm = rt.newContext({
    intrinsics: { BaseObjects: true, Eval: true, JSON: true },
  });
  const handles: QuickJSHandle[] = [];
  const dispose = () => {
    for (const h of handles) h.dispose();
    vm.dispose();
    rt.dispose();
  };
  const evaluate = (code: string) => {
    const result = vm.evalCode(code, path, { type: "global", strict: true });
    if (result.error) {
      result.error.dispose();
      throw new Error(`Could not compile component ${path} within VM limits.`);
    }
    handles.push(result.value);
    return result.value;
  };
  try {
    const invoke = evaluate(BOOT);
    const factory = evaluate(
      `(function(){"use strict";${body}\nreturn sample;})`,
    );
    return {
      dispose,
      sample(ctx: unknown): ComponentCommand[] {
        const input = JSON.stringify(ctx);
        if (!input || input.length > MAX_INPUT)
          throw new Error("Component input limit exceeded.");
        remaining = 32;
        const encoded = vm.newString(input);
        try {
          const result = vm.callFunction(
            invoke,
            vm.undefined,
            factory,
            encoded,
          );
          try {
            if (result.error)
              throw new Error(
                `Component ${path} interrupted or exceeded its VM budget.`,
              );
            const output = vm.getString(result.value);
            if (output.startsWith("!")) throw new Error(output.slice(1));
            return decodeCommands(output);
          } finally {
            result.dispose();
          }
        } finally {
          encoded.dispose();
        }
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

/** Only call for sources approved by the host. No authored script runs until sample. */
export async function prepareComponentVM(
  sources: Record<string, string>,
  options?: { wasmModule?: object },
): Promise<ComponentVM> {
  const entries = Object.entries(sources);
  if (entries.length > MAX_SCRIPTS)
    throw new Error("Component source limit exceeded.");
  const scripts = new Map<string, ReturnType<typeof compile>>();
  const errors = new Map<string, Error>();
  if (entries.length) {
    // Some hosts permit instantiating only a precompiled, bundled engine.
    // This is a host option, never an asset in the effect or project.
    const wasmModule = options?.wasmModule;
    if (
      wasmModule !== undefined &&
      !(wasmModule instanceof WebAssembly.Module)
    ) {
      throw new Error(
        "Expected the host’s compiled QuickJS WebAssembly.Module.",
      );
    }
    const module = await newQuickJSWASMModuleFromVariant(
      wasmModule ? newVariant(variant, { wasmModule }) : variant,
    );
    for (const [path, source] of entries) {
      try {
        scripts.set(path, compile(module, path, source));
      } catch (error) {
        errors.set(
          path,
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    }
  }
  return {
    errors,
    sample(path, ctx) {
      const script = scripts.get(path);
      if (!script)
        throw (
          errors.get(path) ?? new Error(`Missing component script ${path}.`)
        );
      return script.sample(ctx);
    },
    dispose() {
      for (const script of scripts.values()) script.dispose();
      scripts.clear();
      errors.clear();
    },
  };
}
