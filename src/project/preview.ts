import { version, peerDependencies } from "../../package.json";
import { isVfxComponentScriptPath } from "../runtime/assets/paths";

/** Inert pack metadata used by disk, browser and CLI readers. */
export interface PreviewManifest {
  [key: string]: unknown;
  schemaVersion: 1;
  adapterApi: 1;
  id: string;
  name: string;
  version: string;
  backend: "three3d";
  runtime: string;
  three: string;
  entry: string;
  scenarios?: string[];
  files: { path: string; size: number; sha256: string }[];
}

export const PREVIEW_ROOT = ".nixie/preview";
export const MAX_MANIFEST = 256 * 1024;
export const MAX_SCRIPT = 128 * 1024;
export const MAX_PACK = 64 * 1024 * 1024;
export const DATA_PATH =
  /\.(?:png|jpe?g|gif|webp|bmp|svg|avif|glb|gltf|json|material|glsl|bin|cube|wgsl)$/i;

export function safePath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.length <= 1024 &&
    !/[\\:?#%]/u.test(path) &&
    [...path].every((c) => c.charCodeAt(0) >= 32) &&
    path
      .split("/")
      .every(
        (p) =>
          !!p &&
          !p.startsWith(".") &&
          !p.endsWith(".") &&
          p.trim() === p &&
          p.toLowerCase() !== "node_modules",
      )
  );
}

export function isComponentPath(path: string): boolean {
  return safePath(path) && isVfxComponentScriptPath(path);
}

export function checkScriptImport(path: string, bytes: Uint8Array) {
  if (
    !isComponentPath(path) ||
    !bytes.byteLength ||
    bytes.byteLength > MAX_SCRIPT
  )
    throw new Error(
      "Import component scripts under components/ (128 KiB maximum each).",
    );
  new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

export function parsePreviewManifest(bytes: Uint8Array): PreviewManifest {
  if (bytes.byteLength > MAX_MANIFEST)
    throw new Error("Preview manifest is too large");
  const m = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  ) as PreviewManifest;
  if (
    !m ||
    m.schemaVersion !== 1 ||
    m.adapterApi !== 1 ||
    m.backend !== "three3d" ||
    ![m.id, m.name, m.version, m.runtime, m.three].every(
      (v) => typeof v === "string" && !!v.trim(),
    ) ||
    !safePath(m.entry) ||
    !m.entry.endsWith(".mjs") ||
    !Array.isArray(m.files) ||
    m.files.length > 512 ||
    (m.scenarios !== undefined &&
      (!Array.isArray(m.scenarios) ||
        m.scenarios.some((s) => typeof s !== "string" || !s.trim())))
  )
    throw new Error(
      "Unsupported preview manifest. Expected a self-contained Three adapter v1.",
    );
  let total = 0;
  const paths = new Set<string>();
  const folded = new Set(["manifest.json"]);
  for (const f of m.files) {
    if (
      !f ||
      !safePath(f.path) ||
      folded.has(f.path.toLowerCase()) ||
      (f.path === m.entry ? !f.size : !DATA_PATH.test(f.path)) ||
      !Number.isSafeInteger(f.size) ||
      f.size < 0 ||
      typeof f.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(f.sha256) ||
      (total += f.size) > MAX_PACK
    )
      throw new Error(
        "Invalid preview file, duplicate or pack larger than 64 MiB",
      );
    paths.add(f.path);
    folded.add(f.path.toLowerCase());
  }
  if (!paths.has(m.entry)) throw new Error("Preview entry is not declared");
  return m;
}

/** The pack bundles its own renderer. Library pins are diagnostic only.
 * Adapter API, backend, schema and asset integrity are the hard gates. */
export function previewCompatibilityWarnings(
  manifest: Pick<PreviewManifest, "runtime" | "three">,
): string[] {
  const warnings: string[] = [];
  if (manifest.runtime !== version)
    warnings.push(
      `Preview uses nixie-fx ${manifest.runtime}. The host uses ${version}.`,
    );
  const pin = /^0\.(\d+)\.\d+$/.exec(manifest.three);
  const supported = /^>=0\.(\d+)\.0 <0\.(\d+)\.0$/.exec(peerDependencies.three);
  if (
    !pin ||
    !supported ||
    Number(pin[1]) < Number(supported[1]) ||
    Number(pin[1]) >= Number(supported[2])
  )
    warnings.push(
      `Preview uses Three ${manifest.three}. The host's tested range is ${peerDependencies.three}.`,
    );
  return warnings;
}
