import { createInterface } from "node:readline";
import { projectFolder } from "./prefabFiles";
import { applyStage, prefabOperation, prefabTools } from "./prefabs";

const supported = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** One connection, bound to the folder selected at server startup. */
export async function servePrefabs(
  root: string,
  lines: AsyncIterable<string>,
  stdout: (s: string) => void,
) {
  let phase: "start" | "initializing" | "ready" = "start";
  for await (const line of lines) {
    let req;
    const fail = (code: number, message: string, id: unknown = null) =>
      stdout(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
    try {
      req = JSON.parse(line);
    } catch {
      fail(-32700, "Parse error");
      continue;
    }
    if (req?.jsonrpc !== "2.0" || typeof req.method !== "string") {
      fail(-32600, "Invalid request");
      continue;
    }
    const { method, id, params } = req;
    if (id === undefined) {
      if (method === "notifications/initialized" && phase === "initializing")
        phase = "ready";
      continue;
    }
    if (typeof id !== "string" && !Number.isSafeInteger(id)) {
      fail(-32600, "Invalid request ID");
      continue;
    }
    const send = (result: unknown) =>
      stdout(JSON.stringify({ jsonrpc: "2.0", id, result }));
    if (method === "ping") {
      send({});
      continue;
    }
    if (method === "initialize" && phase === "start") {
      const requested = params?.protocolVersion;
      send({
        protocolVersion: supported.includes(requested)
          ? requested
          : supported[0],
        serverInfo: { name: "nixie-fx", version: "1.0.0" },
        capabilities: { tools: {} },
      });
      phase = "initializing";
      continue;
    }
    if (phase !== "ready") {
      fail(-32002, "Initialize the session first", id);
      continue;
    }
    if (method === "tools/list") {
      send({ tools: prefabTools });
      continue;
    }
    if (method !== "tools/call") {
      fail(-32601, "Method not found", id);
      continue;
    }
    if (!prefabTools.some((t) => t.name === params?.name)) {
      fail(-32602, "Unknown tool", id);
      continue;
    }
    try {
      const result = await prefabOperation(
        root,
        params.name.slice("nixie_".length),
        params.arguments ?? {},
      );
      send({ content: [{ type: "text", text: JSON.stringify(result) }] });
    } catch (error) {
      send({
        isError: true,
        content: [{ type: "text", text: message(error) }],
      });
    }
  }
}

export async function runPrefabCommand(
  argv: readonly string[],
  cwd: string,
  stdout: (s: string) => void,
) {
  if (argv[0] === "mcp") {
    if (argv.length !== 2)
      throw new Error("Expected nixie-fx mcp <project-folder>");
    const { root } = await projectFolder(cwd, argv[1]);
    await servePrefabs(
      root,
      createInterface({ input: process.stdin, crlfDelay: Infinity }),
      stdout,
    );
    return 0;
  }
  if (argv.length < 3 || argv.length > 4)
    throw new Error(
      "Expected nixie-fx prefab <operation> <project-folder> [json or stage ID]",
    );
  const { root } = await projectFolder(cwd, argv[2]);
  const result =
    argv[1] === "apply"
      ? await applyStage(root, argv[3] ?? "")
      : await prefabOperation(
          root,
          argv[1].replace(/-/g, "_"),
          JSON.parse(argv[3] ?? "{}"),
        );
  stdout(JSON.stringify(result));
  return (result as { valid?: boolean }).valid === false ? 1 : 0;
}
