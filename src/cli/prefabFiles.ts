import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  EDITOR_PROJECT_FILE_NAME,
  parseEditorProjectFile,
  safePath,
} from "../project";

export const digest = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

export function relativeName(value: unknown): string {
  if (!safePath(value))
    throw new Error("Expected a safe project-relative path.");
  return value;
}

// Project roots are resolved once. Refuse symlinks even if they happen to
// point inside today. Only trusted constants may name internal dot folders.
export async function folder(root: string, path: string, create = false) {
  let directory = root;
  if (path === ".") return root;
  for (const part of path.split("/")) {
    directory = join(directory, part);
    if (create)
      await mkdir(directory).catch((error) => {
        if (error.code !== "EEXIST") throw error;
      });
    if (!(await lstat(directory)).isDirectory())
      throw new Error("Expected a project directory without symlinks.");
  }
  return directory;
}

export async function bytes(
  root: string,
  path: string,
  limit = 16 * 1024 * 1024,
) {
  await folder(root, dirname(path));
  const name = join(root, path);
  const info = await lstat(name);
  if (!info.isFile() || info.size > limit || info.nlink > 1)
    throw new Error("Expected a bounded regular project file without links.");
  const handle = await open(
    name,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const actual = await handle.stat();
    if (
      info.ino !== actual.ino ||
      info.dev !== actual.dev ||
      actual.size > limit
    )
      throw new Error("File changed during read.");
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export async function projectFolder(cwd: string, path: string) {
  const root = await realpath(resolve(cwd, path));
  const raw = await bytes(root, EDITOR_PROJECT_FILE_NAME, 256 * 1024);
  const project = parseEditorProjectFile(raw.toString());
  const local = (p: string) => (p === "." ? p : relativeName(p));
  const effects = await folder(root, local(project.settings.effectDataPath));
  const assets = await folder(root, local(project.settings.assetRootPath));
  return { root, project, effects, assets, projectRevision: digest(raw) };
}

export async function replaceFile(
  path: string,
  content: string,
  check?: () => Promise<void>,
) {
  const temp = join(dirname(path), ".nixie-" + randomUUID() + ".tmp");
  await writeFile(temp, content, { flag: "wx", mode: 0o600 });
  try {
    await check?.();
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

export function sameRevision(expected: unknown, current: string) {
  if (expected !== current)
    throw new Error("Revision conflict. Inspect again and restage the edit.");
}

export type ProjectFolder = Awaited<ReturnType<typeof projectFolder>>;
