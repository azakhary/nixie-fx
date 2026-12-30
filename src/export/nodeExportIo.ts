import {
  constants,
  copyFileSync,
  cpSync,
  lstatSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, dirname, relative, isAbsolute, sep } from "node:path";
import type { ExportIo, ExportIoDirent } from "./io";

/** node:fs-backed ExportIo used by the dev server middleware and tests. */
export const nodeExportIo: ExportIo = {
  isContainedFile: (root, path) => {
    const local = relative(realpathSync(root), realpathSync(path));
    return Promise.resolve(
      local === relative(root, path) &&
        local !== ".." &&
        !local.startsWith(".." + sep) &&
        !isAbsolute(local),
    );
  },
  stageDirectory: (root, preserve) => {
    mkdirSync(dirname(root), { recursive: true });
    const temp = mkdtempSync(join(dirname(root), ".nixie-export-"));
    const path = join(temp, "next");
    const previous = join(temp, "previous");
    let committed = false;
    try {
      if (preserve && existsSync(root)) {
        cpSync(root, path, {
          recursive: true,
          mode: constants.COPYFILE_FICLONE,
          filter(file) {
            if (lstatSync(file).isSymbolicLink())
              throw new Error(
                "Refusing to stage a symlink in the export directory.",
              );
            return true;
          },
        });
      } else mkdirSync(path);
    } catch (error) {
      rmSync(temp, { force: true, recursive: true });
      throw error;
    }
    return Promise.resolve({
      path,
      commit() {
        if (existsSync(root)) renameSync(root, previous);
        try {
          renameSync(path, root);
          committed = true;
        } catch (error) {
          if (existsSync(previous)) renameSync(previous, root);
          throw error;
        }
        return Promise.resolve();
      },
      cleanup() {
        // A failed rollback must leave the user's original output intact.
        if (committed || !existsSync(previous))
          rmSync(temp, { force: true, recursive: true });
        return Promise.resolve();
      },
    });
  },
  exists: (path) => Promise.resolve(existsSync(path)),
  isFile: (path) =>
    Promise.resolve(existsSync(path) && statSync(path).isFile()),
  isDirectory: (path) =>
    Promise.resolve(existsSync(path) && statSync(path).isDirectory()),
  readDir: (path) =>
    Promise.resolve(
      readdirSync(path, { withFileTypes: true }).map<ExportIoDirent>(
        (entry) => ({
          name: entry.name,
          isFile: entry.isFile(),
          isDirectory: entry.isDirectory(),
        }),
      ),
    ),
  readTextFile: (path) => Promise.resolve(readFileSync(path, "utf8")),
  writeTextFile: (path, text) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return Promise.resolve();
  },
  copyFile: (source, target) => {
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
    return Promise.resolve();
  },
  fileSize: (path) => Promise.resolve(statSync(path).size),
  resetDir: (path) => {
    rmSync(path, { recursive: true, force: true });
    mkdirSync(path, { recursive: true });
    return Promise.resolve();
  },
  deleteFile: (path) => {
    rmSync(path, { force: true });
    return Promise.resolve();
  },
  homeDir: () => homedir(),
};
