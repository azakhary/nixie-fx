import {
  previewCompatibilityWarnings,
  parsePreviewManifest,
  PREVIEW_ROOT,
  MAX_MANIFEST,
} from "../project";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { bytes, digest, folder, sameRevision } from "./prefabFiles";

export async function packRevision(root: string) {
  try {
    return digest(
      await bytes(root, PREVIEW_ROOT + "/manifest.json", MAX_MANIFEST),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "none";
    throw error;
  }
}

export async function readPack(root: string, incoming = false) {
  const path = incoming ? ".nixie/incoming" : PREVIEW_ROOT;
  const raw = await bytes(root, path + "/manifest.json", MAX_MANIFEST);
  const manifest = parsePreviewManifest(raw);
  const files = new Map<string, Buffer>();
  for (const { path: name, size, sha256 } of manifest.files) {
    const data = await bytes(root, path + "/" + name, size);
    if (size !== data.length || digest(data) !== sha256)
      throw new Error("Preview pack size or digest mismatch for " + name);
    if (name === manifest.entry)
      new TextDecoder("utf-8", { fatal: true }).decode(data);
    files.set(name, data);
  }
  return {
    manifest,
    raw,
    revision: digest(raw),
    files,
    warnings: previewCompatibilityWarnings(manifest),
  };
}

// Both directories are on the same filesystem. Nothing is trusted as a
// side effect of installation. Preserve an existing pack for rollback.
export async function installPack(
  root: string,
  pack: Awaited<ReturnType<typeof readPack>>,
  expected: string,
) {
  const base = await folder(root, ".nixie", true);
  const current = join(base, "preview");
  const temp = await mkdtemp(join(base, ".pack-"));
  try {
    for (const [name, data] of pack.files) {
      await folder(temp, dirname(name), true);
      await writeFile(join(temp, name), data, { flag: "wx" });
    }
    await writeFile(join(temp, "manifest.json"), pack.raw, { flag: "wx" });
    sameRevision(expected, await packRevision(root));
    const backup =
      expected !== "none"
        ? join(await mkdtemp(join(base, ".previous-")), "preview")
        : null;
    if (backup) await rename(current, backup);
    try {
      await rename(temp, current);
    } catch (error) {
      if (backup) await rename(backup, current);
      throw error;
    }
    return { installed: pack.revision, backup: backup?.slice(root.length + 1) };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
