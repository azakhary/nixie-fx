import { expandMaterialSubgraphs } from "../runtime/materials/subgraphs";
import { shaderIncludePaths } from "../runtime/materials/shaderCode";
import {
  extname,
  isAbsolute,
  normalize,
  relative,
  resolve,
} from "../lib/pathx";
import type { ExportIo } from "./io";
import {
  compileVfxExport,
  type CompileVfxExportInput,
  dedupeManifestAssets,
} from "./compiler";
import {
  validateVfxMeshAssetPath,
  validateVfxShaderIncludePath,
  validateVfxTextureAssetPath,
} from "../runtime/assets/paths";
import {
  VFX_ASSET_REDIRECTS_FILE,
  normalizeAssetRedirectMap,
  resolveAssetRedirectPath,
  rewriteAssetRedirectPaths,
  type VfxAssetRedirectMap,
} from "../runtime/assets/assetRedirects";
import {
  createVfxValidationResult,
  mergeVfxValidationResults,
  type VfxExportBlocker,
  type VfxValidationIssue,
  type VfxValidationResult,
} from "../runtime/schema/validation";
import {
  materialCodeSections,
  normalizeShaderGraph,
  type ShaderGraph,
} from "../runtime/schema/materials";
import { EDITOR_PROJECT_FILE_NAME } from "../project/settings";
import { createVfxSourceHash } from "./hash";
import {
  componentInventoryDigest,
  readComponentSource,
} from "./componentSources";
import type { VfxAssetRef } from "../runtime/assets/types";
import type {
  VfxCompiledEffect,
  VfxExportedEffect,
  VfxExportManifest,
  VfxExportWriteDiagnostics,
  VfxExportWriteResult,
  VfxExportWrittenFile,
  VfxManifestAssetEntry,
  VfxManifestEffectEntry,
} from "./schema";

const MANIFEST_FILE = "manifest.json";
const DIAGNOSTICS_FILE = "export-diagnostics.json";
const EFFECTS_DIR = "effects";
const MATERIAL_EXTENSION = ".material";

export interface WriteVfxExportFromProjectOptions {
  projectRoot: string;
  effectDataPath: string;
  effectFile?: string;
  assetRootPath?: string;
  outputPath: string;
  allowExternalOutput?: boolean;
  generatedAt?: string;
}

interface ProjectRelativeDirectory {
  absolutePath: string;
  relativePath: string;
}

interface SourceEffectFile {
  absolutePath: string;
  relativePath: string;
}

interface ProjectMaterialContext {
  expandedGraphIds?: Set<string>;
  graphs: Record<string, ShaderGraph>;
  assetPaths: Record<string, string>;
}

export async function writeVfxExportWithIo(
  options: WriteVfxExportFromProjectOptions,
  io: ExportIo,
): Promise<VfxExportWriteResult> {
  const projectRoot = resolve(options.projectRoot);
  const effectsRoot = resolveProjectEffectDataDirectory(
    projectRoot,
    options.effectDataPath,
    "Effect data path",
    io,
  );
  const outputRoot = resolveProjectOutputDirectory(
    projectRoot,
    options.outputPath,
    options.allowExternalOutput === true,
    io,
  );
  const assetRoot = resolveProjectAssetRootDirectory(
    projectRoot,
    options.assetRootPath ?? "assets",
    "Asset root path",
    io,
  );
  // The bundle keeps its first export timestamp. The loader requires every
  // effect file's `generatedAt` to equal the manifest's, so a fresh timestamp
  // would rewrite every effect file on each export and bury the one real change
  // in version-control noise. Content changes are tracked by `sourceHash`.
  const previousManifest = await readExistingExportManifest(
    outputRoot.absolutePath,
    io,
  );
  const previousStamp = previousManifest?.generatedAt;
  const generatedAt =
    options.generatedAt ??
    (typeof previousStamp === "string" && previousStamp
      ? previousStamp
      : new Date().toISOString());
  assertOutputDoesNotContainSourceRoots(outputRoot.absolutePath, [
    effectsRoot.absolutePath,
    assetRoot.absolutePath,
  ]);
  const assetRedirects = await readExportAssetRedirectMap(
    assetRoot.absolutePath,
    io,
  );
  // Incremental mode: a single requested effect is compiled, validated and
  // merged into whatever bundle already sits in the output folder, instead of
  // wiping and rewriting every effect.
  const allFiles = await listSourceEffectFiles(effectsRoot.absolutePath, io, {
    excludeRoots: [outputRoot.absolutePath],
  });
  const selected = selectSourceEffectFiles(allFiles, options.effectFile);
  // Scripts may be shared across effects. Rebuild every dependent when a
  // script changed rather than shipping mismatched source and digest pairs.
  const scripts: ScriptSnapshots = new Map();
  let incremental = options.effectFile !== undefined;
  if (incremental && previousManifest) {
    for (const asset of previousManifest.assets) {
      if (asset.type !== "componentScript") continue;
      const snapshot = await snapshotScript(assetRoot, asset.path, scripts, io);
      if (typeof snapshot === "string" || snapshot.sha256 !== asset.sha256) {
        incremental = false;
        break;
      }
    }
  }
  const sourceFiles = incremental ? selected : allFiles;
  const materialContext = await listProjectMaterialContext(assetRoot, io, {
    excludeRoots: [outputRoot.absolutePath],
  });
  const compileInputs: CompileVfxExportInput[] = [];
  for (const file of sourceFiles) {
    const effect = JSON.parse(
      await io.readTextFile(file.absolutePath),
    ) as unknown;
    compileInputs.push({
      effect: rewriteAssetRedirectPaths(effect, assetRedirects),
      effectPath: createCompiledEffectPath(file.relativePath),
      sourceEffectFile: file.relativePath,
    });
  }
  const compiled = compileVfxExport(compileInputs, {
    generatedAt,
    validation: {
      materialGraphs: materialContext.graphs,
      shaderIncludes: await readShaderIncludes(
        Object.values(materialContext.graphs),
        assetRoot.absolutePath,
        io,
      ),
    },
    materialAssetPaths: materialContext.assetPaths,
  });
  const validation = mergeVfxValidationResults([
    compiled.validation,
    await validateCompiledAssets(
      compiled.effects,
      assetRoot,
      assetRedirects,
      io,
      scripts,
    ),
  ]);

  if (!validation.valid) {
    // Keep the last working bundle available on a failed refresh.
    if (!incremental && !previousManifest)
      await io.resetDir(outputRoot.absolutePath);
    const diagnostics: VfxExportWriteDiagnostics = {
      kind: "vfx-export-diagnostics",
      version: compiled.manifest.version,
      generatedAt,
      projectRoot,
      effectDataPath: effectsRoot.relativePath,
      assetRootPath: assetRoot.relativePath,
      outputPath: outputRoot.relativePath,
      effectCount: compiled.effects.length,
      validation,
    };
    const writtenFiles = [
      await writeJsonFile(
        outputRoot.absolutePath,
        DIAGNOSTICS_FILE,
        diagnostics,
        {
          kind: "diagnostics",
          projectOutputPath: outputRoot.relativePath,
        },
        io,
      ),
    ];
    return {
      ok: false,
      blocked: true,
      generatedAt,
      projectRoot,
      effectDataPath: effectsRoot.relativePath,
      assetRootPath: assetRoot.relativePath,
      outputPath: outputRoot.relativePath,
      effectCount: compiled.effects.length,
      writtenFiles,
      validation,
      diagnostics,
    };
  }

  for (const asset of compiled.manifest.assets) {
    if (asset.type === "componentScript") {
      const snapshot = scripts.get(asset.path);
      if (!snapshot || typeof snapshot === "string")
        throw new Error("Missing validated component source.");
      asset.sha256 = snapshot.sha256;
    }
  }

  // Incremental merge: read the bundle already on disk, keep every other
  // effect, and republish it alongside the freshly compiled one.
  const carried = incremental
    ? await readCarriedExportEffects(compiled.effects, outputRoot, io)
    : { effects: [], previousManifest: null };
  const manifest = incremental
    ? mergeIncrementalManifest(
        compiled.manifest,
        compiled.effects,
        carried.effects,
        generatedAt,
      )
    : compiled.manifest;

  const digest = await componentInventoryDigest(manifest);
  if (digest) manifest.componentDigest = digest;

  // Stage full and prefab exports on the output volume. File System Access
  // lacks atomic directory renames. There, commit the manifest last.
  const stage =
    !incremental || manifest.version === 3 || previousManifest?.version === 3
      ? await io.stageDirectory?.(outputRoot.absolutePath, incremental)
      : undefined;
  try {
    if (stage) outputRoot.absolutePath = stage.path;
    else if (!incremental) await io.resetDir(outputRoot.absolutePath);
    const writtenFiles: VfxExportWrittenFile[] = [];
    for (const effect of compiled.effects) {
      writtenFiles.push(
        await writeJsonFile(
          outputRoot.absolutePath,
          effect.path,
          effect.effect,
          {
            kind: "effect",
            projectOutputPath: outputRoot.relativePath,
          },
          io,
        ),
      );
    }
    for (const asset of compiled.manifest.assets) {
      const materialId = Object.keys(materialContext.assetPaths).find(
        (id) => materialContext.assetPaths[id] === asset.path,
      );
      if (materialId && materialContext.expandedGraphIds?.has(materialId)) {
        writtenFiles.push(
          await writeJsonFile(
            outputRoot.absolutePath,
            asset.path,
            materialContext.graphs[materialId],
            { kind: "asset", projectOutputPath: outputRoot.relativePath },
            io,
          ),
        );
        continue;
      }
      writtenFiles.push(
        await copyExportAsset(
          assetRoot.absolutePath,
          outputRoot.absolutePath,
          outputRoot.relativePath,
          asset.path,
          io,
          scripts,
        ),
      );
    }
    // Carried effect files only ever change in `generatedAt`, which the loader
    // requires to equal the manifest's. Their `sourceHash` is untouched, so the
    // bundle stays a faithful export of unchanged sources.
    for (const entry of carried.effects) {
      if (entry.effect.generatedAt === generatedAt) continue;
      writtenFiles.push(
        await writeJsonFile(
          outputRoot.absolutePath,
          entry.manifestEntry.path,
          { ...entry.effect, generatedAt },
          { kind: "effect", projectOutputPath: outputRoot.relativePath },
          io,
        ),
      );
    }
    if (incremental) {
      writtenFiles.push(
        ...(await deleteOrphanExportFiles(
          carried.previousManifest,
          manifest,
          outputRoot,
          io,
        )),
      );
    }
    writtenFiles.push(
      await writeJsonFile(
        outputRoot.absolutePath,
        MANIFEST_FILE,
        manifest,
        {
          kind: "manifest",
          projectOutputPath: outputRoot.relativePath,
        },
        io,
      ),
    );

    await stage?.commit();
    return {
      ok: true,
      blocked: false,
      generatedAt,
      projectRoot,
      effectDataPath: effectsRoot.relativePath,
      assetRootPath: assetRoot.relativePath,
      outputPath: outputRoot.relativePath,
      effectCount: compiled.effects.length,
      writtenFiles,
      validation,
      manifest,
    };
  } finally {
    await stage?.cleanup();
  }
}

interface CarriedExportEffect {
  manifestEntry: VfxManifestEffectEntry;
  effect: VfxExportedEffect;
}

interface CarriedExportBundle {
  effects: CarriedExportEffect[];
  previousManifest: VfxExportManifest | null;
}

/**
 * Reads the manifest already in the output folder and returns every effect that
 * must survive an incremental export: the ones the newly compiled effects do
 * NOT replace and whose compiled file is still readable on disk. A missing or
 * corrupt manifest (or effect file) is treated as "nothing to carry" rather
 * than an error, so a broken output folder always heals into a valid bundle.
 */
async function readCarriedExportEffects(
  compiled: readonly VfxCompiledEffect[],
  outputRoot: ProjectRelativeDirectory,
  io: ExportIo,
): Promise<CarriedExportBundle> {
  const previousManifest = await readExistingExportManifest(
    outputRoot.absolutePath,
    io,
  );
  if (!previousManifest) return { effects: [], previousManifest: null };

  const replacedPaths = new Set(compiled.map((entry) => entry.path));
  const replacedSourceIds = new Set(
    compiled.map((entry) => entry.sourceEffectId),
  );
  const replacedIds = new Set(compiled.map((entry) => entry.effect.id));
  const effects: CarriedExportEffect[] = [];
  for (const entry of previousManifest.effects) {
    if (
      replacedPaths.has(entry.path) ||
      replacedSourceIds.has(entry.sourceEffectId) ||
      replacedIds.has(entry.id)
    ) {
      continue;
    }
    const effect = await readExportedEffectFile(
      outputRoot.absolutePath,
      entry.path,
      io,
    );
    // A manifest entry whose compiled file vanished cannot be carried: keeping
    // it would produce a manifest the loader rejects.
    if (!effect || effect.sourceHash !== entry.sourceHash) continue;
    effects.push({ manifestEntry: entry, effect });
  }
  return { effects, previousManifest };
}

/**
 * Merges the freshly compiled single-effect manifest with the carried entries.
 *
 * - `effects`: carried entries first (in their previous order), then the
 *   compiled ones, so re-exporting one effect does not reshuffle the bundle.
 * - `assets`: union of the effect files' own asset lists, deduped by path
 *   (the loader requires unique asset paths). Assets no longer referenced by
 *   any surviving effect simply fall out of the union.
 * - `validation`: union of the per-entry validations, which is exactly what a
 *   full export writes. Entries from a pre-0.1.11 manifest carry no stored
 *   validation and therefore contribute nothing.
 * - `sourceHash`: recomputed over the merged `{path, sourceHash}` list, which
 *   is the value `loadVfxExportBundle` recomputes and compares.
 */
function mergeIncrementalManifest(
  compiledManifest: VfxExportManifest,
  compiledEffects: readonly VfxCompiledEffect[],
  carried: readonly CarriedExportEffect[],
  generatedAt: string,
): VfxExportManifest {
  // Same order a full export writes (source files sorted numerically), so a
  // per-effect export changes that effect's entry in place instead of moving it.
  const assetsByPath = new Map<string, readonly VfxAssetRef[]>();
  for (const entry of carried) {
    assetsByPath.set(entry.manifestEntry.path, entry.effect.assets);
  }
  for (const effect of compiledEffects) {
    assetsByPath.set(effect.path, effect.assets);
  }
  const effects: VfxManifestEffectEntry[] = [
    ...carried.map((entry) => entry.manifestEntry),
    ...compiledManifest.effects,
  ].sort((a, b) =>
    (a.sourceEffectFile ?? a.path).localeCompare(
      b.sourceEffectFile ?? b.path,
      undefined,
      { numeric: true },
    ),
  );
  const assets = dedupeManifestAssets(
    effects.flatMap((entry) => assetsByPath.get(entry.path) ?? []),
  );
  return {
    ...compiledManifest,
    version: carried.reduce<VfxExportManifest["version"]>(
      (v, c) => (c.effect.version > v ? c.effect.version : v),
      compiledManifest.version,
    ),
    generatedAt,
    sourceHash: createVfxSourceHash(
      effects.map((entry) => ({
        path: entry.path,
        sourceHash: entry.sourceHash,
      })),
    ),
    effects,
    assets,
    validation: mergeVfxValidationResults(
      effects.map(
        (entry) => entry.validation ?? createVfxValidationResult([], []),
      ),
    ),
  };
}

/**
 * Deletes files the previous manifest declared and the merged one no longer
 * does — orphaned assets plus compiled effect files of replaced/renamed
 * entries. Only paths that resolve INSIDE the output root are touched, and a
 * backend without `deleteFile` keeps the stale files instead.
 */
async function deleteOrphanExportFiles(
  previousManifest: VfxExportManifest | null,
  manifest: VfxExportManifest,
  outputRoot: ProjectRelativeDirectory,
  io: ExportIo,
): Promise<VfxExportWrittenFile[]> {
  const deleteFile = io.deleteFile?.bind(io);
  if (!previousManifest || !deleteFile) return [];
  const keptAssets = new Set(manifest.assets.map((asset) => asset.path));
  const keptEffects = new Set(manifest.effects.map((entry) => entry.path));
  const orphans = [
    ...previousManifest.assets
      .filter((asset) => !keptAssets.has(asset.path))
      .map((asset) => asset.path),
    ...previousManifest.effects
      .filter((entry) => !keptEffects.has(entry.path))
      .map((entry) => entry.path),
  ];

  const removed: VfxExportWrittenFile[] = [];
  for (const path of orphans) {
    let target: string;
    try {
      target = resolve(
        outputRoot.absolutePath,
        normalizeSafeProjectRelativePath(path, "Export file path"),
      );
      assertPathInside(
        outputRoot.absolutePath,
        target,
        "Export file path escapes output folder",
      );
    } catch {
      continue;
    }
    if (!(await io.isFile(target))) continue;
    await deleteFile(target);
    removed.push({
      kind: "removed",
      path: `${outputRoot.relativePath}/${path}`.replace(/\\/g, "/"),
      bytes: 0,
    });
  }
  return removed;
}

async function readExistingExportManifest(
  outputRoot: string,
  io: ExportIo,
): Promise<VfxExportManifest | null> {
  const target = resolve(outputRoot, MANIFEST_FILE);
  if (!(await io.isFile(target))) return null;
  try {
    const parsed = JSON.parse(
      await io.readTextFile(target),
    ) as VfxExportManifest;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.kind !== "vfx-manifest" ||
      !Array.isArray(parsed.effects) ||
      !Array.isArray(parsed.assets)
    ) {
      return null;
    }
    return {
      ...parsed,
      effects: parsed.effects.filter(isUsableManifestEffectEntry),
      assets: parsed.assets.filter(
        (asset): asset is VfxManifestAssetEntry =>
          !!asset && typeof asset.path === "string",
      ),
    };
  } catch {
    return null;
  }
}

function isUsableManifestEffectEntry(
  entry: VfxManifestEffectEntry,
): entry is VfxManifestEffectEntry {
  return (
    !!entry &&
    typeof entry.id === "string" &&
    typeof entry.path === "string" &&
    typeof entry.sourceHash === "string" &&
    typeof entry.sourceEffectId === "string"
  );
}

async function readExportedEffectFile(
  outputRoot: string,
  path: string,
  io: ExportIo,
): Promise<VfxExportedEffect | null> {
  let target: string;
  try {
    target = resolve(
      outputRoot,
      normalizeSafeProjectRelativePath(path, "Export file path"),
    );
    assertPathInside(
      outputRoot,
      target,
      "Export file path escapes output folder",
    );
  } catch {
    return null;
  }
  if (!(await io.isFile(target))) return null;
  try {
    const parsed = JSON.parse(
      await io.readTextFile(target),
    ) as VfxExportedEffect;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.kind !== "vfx-effect" ||
      !Array.isArray(parsed.assets)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function resolveProjectExportDirectory(
  projectRoot: string,
  rawPath: string,
  label = "Project path",
): ProjectRelativeDirectory {
  const relativePath = normalizeSafeProjectRelativePath(rawPath, label);
  const absolutePath = resolve(projectRoot, relativePath);
  assertPathInside(projectRoot, absolutePath, `${label} escapes project root`);
  return { absolutePath, relativePath };
}

export function resolveProjectOutputDirectory(
  projectRoot: string,
  rawPath: string,
  allowExternal: boolean,
  io?: ExportIo,
): ProjectRelativeDirectory {
  return allowExternal
    ? resolveExternalProjectDirectory(projectRoot, rawPath, "Output path", io)
    : resolveProjectExportDirectory(projectRoot, rawPath, "Output path");
}

export function resolveProjectEffectDataDirectory(
  projectRoot: string,
  rawPath: string,
  label = "Effect data path",
  io?: ExportIo,
): ProjectRelativeDirectory {
  return resolveExternalProjectDirectory(projectRoot, rawPath, label, io);
}

export function resolveProjectAssetRootDirectory(
  projectRoot: string,
  rawPath: string,
  label = "Asset root path",
  io?: ExportIo,
): ProjectRelativeDirectory {
  return resolveExternalProjectDirectory(projectRoot, rawPath, label, io);
}

function resolveExternalProjectDirectory(
  projectRoot: string,
  rawPath: string,
  label: string,
  io?: ExportIo,
): ProjectRelativeDirectory {
  const trimmed = rawPath.trim();
  if (!trimmed) throw new Error(`${label} is required`);
  if (looksLikeProtocolPath(trimmed)) {
    throw new Error(`${label} cannot be a URL or protocol path`);
  }
  const expanded = expandHomePath(trimmed, io);
  const absolutePath = isAbsolute(expanded)
    ? normalize(expanded)
    : resolve(projectRoot, normalize(expanded));
  return { absolutePath, relativePath: trimmed.replace(/\/+$/g, "") || "." };
}

export function normalizeSafeProjectRelativePath(
  rawPath: string,
  label = "Project path",
): string {
  const trimmed = rawPath.trim();
  if (!trimmed) throw new Error(`${label} is required`);
  if (isAbsolute(trimmed)) {
    throw new Error(`${label} must be relative to the project root`);
  }
  const normalized = normalize(trimmed).replace(/\\/g, "/");
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    throw new Error(`${label} must stay inside the project root`);
  }
  return normalized.replace(/^\.\/+/, "");
}

function expandHomePath(path: string, io?: ExportIo): string {
  if (path === "~" || path.startsWith("~/") || path.startsWith("~\\")) {
    const home = io?.homeDir() ?? null;
    if (!home) {
      throw new Error("Home-relative paths are not available here");
    }
    if (path === "~") return home;
    return resolve(home, path.slice(2));
  }
  return path;
}

function looksLikeProtocolPath(path: string): boolean {
  return (
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path) && !/^[a-zA-Z]:[\\/]/.test(path)
  );
}

async function listSourceEffectFiles(
  root: string,
  io: ExportIo,
  options: { excludeRoots?: readonly string[] } = {},
): Promise<SourceEffectFile[]> {
  if (!(await io.exists(root))) return [];
  if (!(await io.isDirectory(root))) {
    throw new Error("Effect data path must point to a folder");
  }
  const excluded = (options.excludeRoots ?? []).map((path) => resolve(path));
  const files: SourceEffectFile[] = [];
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await io.readDir(directory)) {
      if (entry.name.startsWith(".")) continue;
      const absolutePath = resolve(directory, entry.name);
      if (entry.isDirectory) {
        if (
          excluded.some(
            (exclude) =>
              absolutePath === exclude ||
              relative(exclude, absolutePath).startsWith("..") === false,
          )
        ) {
          continue;
        }
        if (await isNestedProjectDirectory(absolutePath, io)) continue;
        await walk(absolutePath);
        continue;
      }
      if (!entry.isFile || extname(entry.name).toLowerCase() !== ".json") {
        continue;
      }
      // Only files carrying the particle-effect envelope are effects. The
      // effect root may legitimately hold other JSON (prepared meshes,
      // settings); without this sniff a shared effects/assets root would
      // block every export on e.g. a mesh file "missing" an effect id.
      // Envelope-only on purpose: an effect with the right envelope but
      // broken content must still surface its validation errors.
      if (!(await hasParticleEffectEnvelope(absolutePath, io))) {
        continue;
      }
      files.push({
        absolutePath,
        relativePath: relative(root, absolutePath).replace(/\\/g, "/"),
      });
    }
  };
  await walk(root);
  return files.sort((a, b) =>
    a.relativePath.localeCompare(b.relativePath, undefined, { numeric: true }),
  );
}

/**
 * A subfolder holding its own `vfx-editor.prj` is a separate project (e.g. a
 * `3d/` subproject inside a `vfx/` project). Its effects, materials and assets
 * belong to that project's own export, so the parent walks past it — otherwise
 * the parent's export blocks on assets it does not own.
 */
async function isNestedProjectDirectory(
  directory: string,
  io: ExportIo,
): Promise<boolean> {
  return io.isFile(resolve(directory, EDITOR_PROJECT_FILE_NAME));
}

async function hasParticleEffectEnvelope(
  absolutePath: string,
  io: ExportIo,
): Promise<boolean> {
  try {
    const parsed = JSON.parse(await io.readTextFile(absolutePath)) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return false;
    const record = parsed as Record<string, unknown>;
    if (record.app === "vfx-editor" && record.kind === "particle-effect") {
      return true;
    }
    // Legacy authoring files carry no envelope; the structural marker is the
    // emitters array. Anything declaring a different kind (compiled
    // "vfx-effect" output, manifests) is not an authoring effect.
    return !("kind" in record) && Array.isArray(record.emitters);
  } catch {
    return false;
  }
}

function selectSourceEffectFiles(
  files: readonly SourceEffectFile[],
  requestedFile: string | undefined,
): SourceEffectFile[] {
  if (requestedFile === undefined) return [...files];

  const relativePath = normalizeSafeProjectRelativePath(
    requestedFile,
    "Effect file path",
  );
  if (extname(relativePath).toLowerCase() !== ".json") {
    throw new Error("Only JSON particle effects can be exported");
  }
  const selected = files.find((file) => file.relativePath === relativePath);
  if (!selected) {
    throw new Error(`Effect file "${relativePath}" was not found`);
  }
  return [selected];
}

// Materials and subgraphs are ordinary project assets: they can live in any
// folder under the asset root, so discovery walks the whole asset root.
async function listProjectMaterialContext(
  assetRoot: ProjectRelativeDirectory,
  io: ExportIo,
  options: { excludeRoots?: readonly string[] } = {},
): Promise<ProjectMaterialContext> {
  const root = assetRoot.absolutePath;
  const excluded = (options.excludeRoots ?? []).map((path) => resolve(path));
  const graphs: Record<string, ShaderGraph> = {};
  const assetPaths: Record<string, string> = {};
  if (!(await io.exists(root))) return { graphs, assetPaths };
  if (!(await io.isDirectory(root))) return { graphs, assetPaths };

  const walk = async (directory: string): Promise<void> => {
    for (const entry of await io.readDir(directory)) {
      if (entry.name.startsWith(".")) continue;
      const absolutePath = resolve(directory, entry.name);
      if (entry.isDirectory) {
        if (
          excluded.some(
            (exclude) =>
              absolutePath === exclude ||
              !relative(exclude, absolutePath).startsWith(".."),
          )
        ) {
          continue;
        }
        if (await isNestedProjectDirectory(absolutePath, io)) continue;
        // Exported bundles (this output or an older copy of it) hold compiled
        // copies of the same graph ids; only the authored sources count.
        if (await readExistingExportManifest(absolutePath, io)) continue;
        await walk(absolutePath);
        continue;
      }
      if (
        !entry.isFile ||
        extname(entry.name).toLowerCase() !== MATERIAL_EXTENSION
      ) {
        continue;
      }
      try {
        const graph = normalizeShaderGraph(
          JSON.parse(await io.readTextFile(absolutePath)) as unknown,
        );
        graphs[graph.id] = graph;
        assetPaths[graph.id] = relative(
          assetRoot.absolutePath,
          absolutePath,
        ).replace(/\\/g, "/");
      } catch {
        // Referenced malformed material files are still caught as missing graph
        // references by project validation because they never enter this map.
      }
    }
  };
  await walk(root);
  const hydrate = (
    graph: ShaderGraph,
    ancestors: string[] = [],
  ): ShaderGraph => {
    if (ancestors.includes(graph.id))
      throw new Error(`Recursive material subgraph: ${graph.name}`);
    return {
      ...graph,
      nodes: graph.nodes.map((node) => {
        if (node.type !== "subgraph") return node;
        const snapshot = node.params.graph as ShaderGraph | undefined;
        const definition = snapshot && graphs[snapshot.id];
        if (!definition)
          throw new Error(`Missing subgraph asset used by ${graph.name}`);
        return {
          ...node,
          params: {
            ...node.params,
            graph: hydrate(definition, [...ancestors, graph.id]),
          },
        };
      }),
    };
  };
  const resolved = Object.fromEntries(
    Object.entries(graphs)
      .filter(([, graph]) => !graph.subgraph)
      .map(([id, graph]) => [id, expandMaterialSubgraphs(hydrate(graph))]),
  );
  return {
    graphs: resolved,
    assetPaths,
    expandedGraphIds: new Set(
      Object.values(graphs)
        .filter((g) => g.nodes.some((n) => n.type === "subgraph"))
        .map((g) => g.id),
    ),
  };
}

/** Text of every `.glsl` file that the code materials reach. Missing ones are left out. */
async function readShaderIncludes(
  graphs: readonly ShaderGraph[],
  assetRoot: string,
  io: ExportIo,
): Promise<Record<string, string>> {
  const texts: Record<string, string> = {};
  const visited = new Set<string>();
  const open = graphs.flatMap((graph) =>
    graph.code
      ? materialCodeSections(graph.code).flatMap(({ text }) =>
          shaderIncludePaths(text),
        )
      : [],
  );
  for (let path = open.pop(); path !== undefined; path = open.pop()) {
    if (visited.has(path)) continue;
    visited.add(path);
    if (!validateVfxShaderIncludePath(path).valid) continue;
    const target = resolve(assetRoot, path);
    if (!(await io.isFile(target))) continue;
    texts[path] = await io.readTextFile(target);
    open.push(...shaderIncludePaths(texts[path]));
  }
  return texts;
}

function createCompiledEffectPath(sourceRelativePath: string): string {
  const relativePath = normalizeSafeProjectRelativePath(
    sourceRelativePath,
    "Effect file path",
  );
  if (!relativePath.endsWith(".json")) {
    throw new Error("Only JSON particle effects can be exported");
  }
  return `${EFFECTS_DIR}/${relativePath}`;
}

type ScriptSnapshots = Map<string, { source: string; sha256: string } | string>;

async function snapshotScript(
  assetRoot: ProjectRelativeDirectory,
  path: string,
  scripts: ScriptSnapshots,
  io: ExportIo,
) {
  const known = scripts.get(path);
  if (known) return known;
  try {
    const snapshot = await readComponentSource(
      assetRoot.absolutePath,
      path,
      io,
    );
    scripts.set(path, snapshot);
    return snapshot;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    scripts.set(path, message);
    return message;
  }
}

async function validateCompiledAssets(
  effects: readonly VfxCompiledEffect[],
  assetRoot: ProjectRelativeDirectory,
  redirects: VfxAssetRedirectMap,
  io: ExportIo,
  scripts: ScriptSnapshots,
): Promise<VfxValidationResult> {
  const issues: VfxValidationIssue[] = [];
  const blockers: VfxExportBlocker[] = [];

  for (const compiled of effects) {
    for (const [assetIndex, asset] of compiled.assets.entries()) {
      const error = await validateCompiledAsset(
        asset,
        assetRoot,
        redirects,
        io,
        scripts,
      );
      if (!error) continue;
      const path = `${
        compiled.sourceEffectFile ?? compiled.path
      }.assets.${assetIndex}.path`;
      const issue: VfxValidationIssue = {
        severity: "error",
        code: "invalid-asset-ref",
        path,
        message: error,
      };
      const blocker: VfxExportBlocker = {
        code: "invalid-asset-ref",
        path,
        message: error,
      };
      issues.push(issue);
      blockers.push(blocker);
    }
  }

  return createVfxValidationResult(issues, blockers);
}

async function validateCompiledAsset(
  asset: VfxAssetRef,
  assetRoot: ProjectRelativeDirectory,
  redirects: VfxAssetRedirectMap,
  io: ExportIo,
  scripts: ScriptSnapshots,
): Promise<string | null> {
  if (asset.path.split(/[\\/]/).includes(".nixie"))
    return "Project preview files cannot be game assets.";
  if (asset.type === "componentScript") {
    const snapshot = await snapshotScript(assetRoot, asset.path, scripts, io);
    if (typeof snapshot === "string") return snapshot;
    asset.sha256 = snapshot.sha256;
    return null;
  }
  if (asset.type === "texture") {
    const validation = validateVfxTextureAssetPath(asset.path);
    if (!validation.valid || !validation.path) return null;
    const resolvedPath = resolveAssetRedirectPath(validation.path, redirects);
    const target = resolve(assetRoot.absolutePath, resolvedPath);
    assertPathInside(
      assetRoot.absolutePath,
      target,
      "Texture asset path escapes asset root",
    );
    if (await io.isFile(target)) return null;
    return `Missing raw texture asset "${asset.path}" in asset root "${assetRoot.relativePath}".`;
  }

  if (asset.type === "mesh") {
    const validation = validateVfxMeshAssetPath(asset.path);
    if (!validation.valid || !validation.path) return null;
    const resolvedPath = resolveAssetRedirectPath(validation.path, redirects);
    const target = resolve(assetRoot.absolutePath, resolvedPath);
    assertPathInside(
      assetRoot.absolutePath,
      target,
      "Mesh asset path escapes asset root",
    );
    if (await io.isFile(target)) return null;
    return `Missing raw mesh asset "${asset.path}" in asset root "${assetRoot.relativePath}".`;
  }

  if (asset.type === "shaderInclude") {
    const validation = validateVfxShaderIncludePath(asset.path);
    if (!validation.valid || !validation.path)
      return validation.message ?? `Invalid shader include "${asset.path}".`;
    if (await io.isFile(resolve(assetRoot.absolutePath, validation.path)))
      return null;
    return `Missing shader include "${asset.path}" in asset root "${assetRoot.relativePath}".`;
  }

  const relativePath = validateMaterialAssetPath(asset.path);
  if (!relativePath) {
    return `Material asset path "${asset.path}" must be a .material file in the asset root.`;
  }
  const target = resolve(assetRoot.absolutePath, relativePath);
  assertPathInside(
    assetRoot.absolutePath,
    target,
    "Material asset path escapes asset root",
  );
  if (await io.isFile(target)) return null;
  return `Missing material asset "${asset.path}" in asset root "${assetRoot.relativePath}".`;
}

function validateMaterialAssetPath(path: string): string | null {
  try {
    const relativePath = normalizeSafeProjectRelativePath(
      path,
      "Material asset path",
    );
    if (extname(relativePath).toLowerCase() !== MATERIAL_EXTENSION) return null;
    return relativePath;
  } catch {
    return null;
  }
}

async function readExportAssetRedirectMap(
  assetRoot: string,
  io: ExportIo,
): Promise<VfxAssetRedirectMap> {
  const target = resolve(assetRoot, VFX_ASSET_REDIRECTS_FILE);
  if (!(await io.exists(target))) return normalizeAssetRedirectMap(null);
  try {
    return normalizeAssetRedirectMap(
      JSON.parse(await io.readTextFile(target)) as unknown,
    );
  } catch {
    return normalizeAssetRedirectMap(null);
  }
}

async function copyExportAsset(
  assetRoot: string,
  outputRoot: string,
  projectOutputPath: string,
  path: string,
  io: ExportIo,
  scripts: ScriptSnapshots,
): Promise<VfxExportWrittenFile> {
  const relativePath = normalizeSafeProjectRelativePath(
    path,
    "Export asset path",
  );
  if (
    relativePath === MANIFEST_FILE ||
    relativePath === DIAGNOSTICS_FILE ||
    relativePath === EFFECTS_DIR ||
    relativePath.startsWith(`${EFFECTS_DIR}/`)
  ) {
    throw new Error(`Export asset path collides with reserved output: ${path}`);
  }
  const source = resolve(assetRoot, relativePath);
  const target = resolve(outputRoot, relativePath);
  assertPathInside(assetRoot, source, "Export asset path escapes asset root");
  assertPathInside(
    outputRoot,
    target,
    "Export asset path escapes output folder",
  );
  const script = scripts.get(path);
  if (script && typeof script !== "string")
    await io.writeTextFile(target, script.source);
  else await io.copyFile(source, target);
  return {
    kind: "asset",
    path: `${projectOutputPath}/${relativePath}`.replace(/\\/g, "/"),
    bytes: await io.fileSize(target),
  };
}

async function writeJsonFile(
  root: string,
  path: string,
  data: unknown,
  options: {
    kind: VfxExportWrittenFile["kind"];
    projectOutputPath: string;
  },
  io: ExportIo,
): Promise<VfxExportWrittenFile> {
  const relativePath = normalizeSafeProjectRelativePath(
    path,
    "Export file path",
  );
  const target = resolve(root, relativePath);
  assertPathInside(root, target, "Export file path escapes output folder");
  const json = `${JSON.stringify(data, null, 2)}\n`;
  await io.writeTextFile(target, json);
  return {
    kind: options.kind,
    path: `${options.projectOutputPath}/${relativePath}`.replace(/\\/g, "/"),
    bytes: new TextEncoder().encode(json).length,
  };
}

function assertPathInside(root: string, target: string, message: string): void {
  const path = relative(root, target);
  if (path.startsWith("..") || isAbsolute(path)) throw new Error(message);
}

function assertOutputDoesNotContainSourceRoots(
  outputRoot: string,
  sourceRoots: readonly string[],
): void {
  for (const sourceRoot of sourceRoots) {
    const path = relative(outputRoot, sourceRoot);
    if (!path.startsWith("..") && !isAbsolute(path)) {
      throw new Error(
        "Output path must not contain the effect data or asset root.",
      );
    }
  }
}
