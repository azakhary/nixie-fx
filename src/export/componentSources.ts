import { validateComponentScript } from "../engine/componentScript";
import { resolve } from "../lib/pathx";
import { isVfxComponentScriptPath } from "../runtime/assets/paths";
import type { ExportIo } from "./io";
import type { VfxExportManifest } from "./schema";

export async function vfxComponentDigest(source: string): Promise<string> {
  const bytes = new TextEncoder().encode(source);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (value) =>
    value.toString(16).padStart(2, "0"),
  ).join("");
}

/** Canonical ordering is independent of input effect order and locale. */
export async function componentInventoryDigest(
  manifest: VfxExportManifest,
): Promise<string | undefined> {
  const inventory = manifest.assets
    .filter((asset) => asset.type === "componentScript")
    .map((asset) => [asset.path, asset.sha256] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (inventory.length === 0) return undefined;
  return vfxComponentDigest(JSON.stringify(inventory));
}

/** Checks integrity against the manifest only. Trust in a particular version
 * of executable content must be established independently by the caller. */
export async function verifyVfxComponentSources(
  manifest: VfxExportManifest,
  sources: Readonly<Record<string, string>>,
): Promise<void> {
  const expected = new Set<string>();
  for (const asset of manifest.assets) {
    if (asset.type !== "componentScript") continue;
    const source = sources[asset.path];
    if (
      !isVfxComponentScriptPath(asset.path) ||
      typeof source !== "string" ||
      !asset.sha256 ||
      (await vfxComponentDigest(source)) !== asset.sha256
    ) {
      throw new Error(`Missing or changed component source "${asset.path}".`);
    }
    expected.add(asset.path);
  }
  if (
    manifest.componentDigest !== undefined &&
    manifest.componentDigest !== (await componentInventoryDigest(manifest))
  ) {
    throw new Error("Component source inventory digest mismatch.");
  }
  for (const path of Object.keys(sources)) {
    if (!expected.has(path))
      throw new Error(`Unexpected component source "${path}".`);
  }
}

/** Capture one verified UTF-8 snapshot for both hashing and writing. Never
 * evaluate a project module during validation or export. */
export async function readComponentSource(
  assetRoot: string,
  path: string,
  io: ExportIo,
) {
  if (!isVfxComponentScriptPath(path))
    throw new Error(`Invalid component script path "${path}".`);
  const file = resolve(assetRoot, path);
  if (!(await io.isFile(file)))
    throw new Error(`Missing component script "${path}".`);
  if (io.isContainedFile && !(await io.isContainedFile(assetRoot, file))) {
    throw new Error(`Component script "${path}" lies outside its asset root.`);
  }
  if ((await io.fileSize(file)) > 128 * 1024)
    throw new Error(`Component script "${path}" exceeds 128 KiB.`);
  const source = (await io.readTextFile(file)).replace(/^\uFEFF/, "");
  if (source.includes("\uFFFD"))
    throw new Error(`Invalid UTF-8 in component script "${path}".`);
  validateComponentScript(source);
  return { source, sha256: await vfxComponentDigest(source) };
}
