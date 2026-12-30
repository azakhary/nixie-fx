import { parse } from "acorn";

const MAX_SOURCE_BYTES = 128 * 1024;

/** Parse without evaluating. Only one synchronous export is part of the component ABI. */
export function validateComponentScript(source: string): void {
  componentFunctionBody(source);
}

/**
 * The runtime compiles this as a factory. Even module-level variables and helper
 * functions are therefore fresh at each sample. Preserve source line numbers.
 */
export function componentFunctionBody(source: string): string {
  if (
    typeof source !== "string" ||
    source.length > MAX_SOURCE_BYTES ||
    new TextEncoder().encode(source).byteLength > MAX_SOURCE_BYTES
  )
    throw new Error("Component scripts must be UTF-8 text of at most 128 KiB.");
  if (source.includes("\0"))
    throw new Error("Unexpected NUL in component source.");

  const tree = parse(source, { sourceType: "module", ecmaVersion: 2022 });
  let start = -1;
  for (const statement of tree.body) {
    if (
      statement.type === "ExportNamedDeclaration" &&
      statement.declaration?.type === "FunctionDeclaration" &&
      statement.declaration.id?.name === "sample"
    ) {
      start = statement.start;
    } else if (statement.type.startsWith("Export")) {
      throw new Error(
        "The only permitted export is function sample(ctx, out).",
      );
    }
  }

  const pending: unknown[] = [tree];
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== "object") continue;
    if ("type" in node) {
      switch (node.type) {
        case "ImportDeclaration":
        case "ImportExpression":
        case "MetaProperty":
          throw new Error("Component scripts cannot import modules.");
        case "AwaitExpression":
        case "YieldExpression":
          throw new Error("Component scripts must be synchronous.");
        case "Literal":
          if ("regex" in node || "bigint" in node)
            throw new Error(
              "RegExp and BigInt literals are unavailable in components.",
            );
          break;
      }
      if (
        ("async" in node && node.async) ||
        ("generator" in node && node.generator)
      ) {
        throw new Error(
          "Components cannot define async functions or generators.",
        );
      }
    }
    for (const child of Object.values(node))
      if (child && typeof child === "object") pending.push(child);
  }
  if (start < 0) throw new Error("Expected export function sample(ctx, out).");
  return source.slice(0, start) + "      " + source.slice(start + 6);
}
