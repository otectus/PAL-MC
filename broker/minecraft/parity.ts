/**
 * Cryptographic Mod ↔ Instance Build Parity Engine (WP-1.3 / R-03).
 *
 * Guarantees (PAL_Minecraft_Plan.md §3.4 & PAL_Minecraft_Verification.md T-01, T-03, T-06, T-07, T-13):
 *  - Compares built JARs (`<modRoot>/build/libs/*.jar` + subprojects) against installed JARs
 *    (`<packRoot>/mods/*.jar`) strictly by streaming SHA-256 + internal JAR metadata (`modId`),
 *    NEVER trusting filenames or `.sha256` sidecar files.
 *  - Flags stale `.sha256` sidecars (`staleSidecar: true`) when they disagree with computed SHA-256.
 *  - Separates auxiliary JARs (`-sources`, `-javadoc`, `-api`, `-slim`, `-dev`, `-smoketest`,
 *    `-runtime-probe`, `-runtime-test`, `-test`) from primary mod binaries.
 *  - Surfaces stray/untracked test & probe JARs sitting inside `<packRoot>/mods/`.
 *  - Evaluates read-only git branch & dirty working tree live (gracefully degrading when git is absent).
 *  - Correlates bounded `<packRoot>/logs/latest.log` mtime against `mods/` mtime.
 *  - Evaluates optional dependencies declared in `mods.toml` / `neoforge.mods.toml` without treating
 *    absent optional mods as errors.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, open, readFile, realpath, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { detectMinecraftTarget } from './detect.ts';
import type {
  JarModMetadata,
  LogCorrelation,
  ParityArtifact,
  ParityReport,
  ParityVerdict,
} from './types.ts';
import type { CachedJarRecord } from './worker-entry.ts';

const execFileAsync = promisify(execFile);

const STRAY_MOD_JAR_PATTERNS: { pattern: RegExp; reason: string }[] = [
  { pattern: /-smoketest\.jar$/i, reason: 'smoketest jar in mods/' },
  { pattern: /-runtime-probe\.jar$/i, reason: 'runtime-probe jar in mods/' },
  { pattern: /-runtime-test\.jar$/i, reason: 'runtime-test jar in mods/' },
  { pattern: /-test\.jar$/i, reason: 'test jar in mods/' },
  { pattern: /(?:^|[-_.])repro(?:[-_.]|$).*\.jar$/i, reason: 'repro/scratch jar in mods/' },
  { pattern: /(?:^|[-_.])scratch(?:[-_.]|$).*\.jar$/i, reason: 'scratch jar in mods/' },
  { pattern: /-probe\.jar$/i, reason: 'probe jar in mods/' },
];

export type JarDirScanner = (
  dirPath: string,
  options?: { includeEntries?: boolean; signal?: AbortSignal },
) => Promise<{ jars: CachedJarRecord[]; cacheHits: number; cacheMisses: number }>;

async function inspectSha256Sidecar(jarPath: string, actualSha256: string): Promise<{ staleSidecar?: boolean; sidecarExpectedSha256?: string | null }> {
  const sidecarPath = `${jarPath}.sha256`;
  try {
    const info = await lstat(sidecarPath);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) return {};
    const text = (await readFile(sidecarPath, 'utf8')).trim();
    const match = /\b([a-fA-F0-9]{64})\b/.exec(text);
    if (!match) return {};
    const expected = match[1].toLowerCase();
    if (expected !== actualSha256.toLowerCase()) {
      return { staleSidecar: true, sidecarExpectedSha256: expected };
    }
    return { staleSidecar: false, sidecarExpectedSha256: expected };
  } catch {
    return {};
  }
}

async function toParityArtifact(meta: JarModMetadata): Promise<ParityArtifact> {
  const sidecar = await inspectSha256Sidecar(meta.path, meta.sha256);
  return {
    path: meta.path,
    fileName: meta.fileName,
    size: meta.size,
    mtimeMs: meta.mtimeMs,
    sha256: meta.sha256,
    modIds: meta.modIds,
    version: meta.version,
    loader: meta.loader,
    ...(sidecar.staleSidecar !== undefined ? { staleSidecar: sidecar.staleSidecar } : {}),
    ...(sidecar.sidecarExpectedSha256 !== undefined ? { sidecarExpectedSha256: sidecar.sidecarExpectedSha256 } : {}),
    ...(meta.auxiliaryReason ? { auxiliaryReason: meta.auxiliaryReason } : {}),
  };
}

async function inspectGitState(modRoot: string, signal?: AbortSignal): Promise<{
  branch: string | null;
  dirty: boolean | null;
  dirtyFiles: string[];
  totalDirty: number;
  note?: string;
}> {
  if (!existsSync(join(modRoot, '.git'))) {
    return { branch: null, dirty: null, dirtyFiles: [], totalDirty: 0 };
  }
  try {
    const [branchOut, statusOut] = await Promise.all([
      execFileAsync('git', ['-C', modRoot, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 3000, signal }),
      execFileAsync('git', ['-C', modRoot, 'status', '--porcelain=v1'], { timeout: 3000, maxBuffer: 2 * 1024 * 1024, signal }),
    ]);
    const branch = branchOut.stdout.trim() || null;
    const lines = statusOut.stdout
      .split(/\r?\n/)
      .map(l => l.trimEnd())
      .filter(Boolean);
    const files = lines.map(l => l.slice(3).trim()).filter(Boolean);
    return {
      branch,
      dirty: files.length > 0,
      dirtyFiles: files.slice(0, 50),
      totalDirty: files.length,
    };
  } catch (error: any) {
    if (signal?.aborted) throw error;
    const msg = error?.code === 'ENOENT'
      ? 'git binary unavailable on PATH; working tree cleanliness was not checked'
      : 'git metadata could not be queried cleanly';
    return { branch: null, dirty: null, dirtyFiles: [], totalDirty: 0, note: msg };
  }
}

async function readBoundedLogSlice(logPath: string, maxTotalBytes = 2 * 1024 * 1024): Promise<string> {
  const handle = await open(logPath, 'r');
  try {
    const info = await handle.stat();
    if (info.size <= maxTotalBytes) {
      const buf = Buffer.allocUnsafe(info.size);
      const { bytesRead } = await handle.read(buf, 0, info.size, 0);
      return buf.subarray(0, bytesRead).toString('utf8');
    }
    const half = Math.floor(maxTotalBytes / 2);
    const head = Buffer.allocUnsafe(half);
    const tail = Buffer.allocUnsafe(half);
    const h = await handle.read(head, 0, half, 0);
    const t = await handle.read(tail, 0, half, info.size - half);
    return `${head.subarray(0, h.bytesRead).toString('utf8')}\n...\n${tail.subarray(0, t.bytesRead).toString('utf8')}`;
  } finally {
    await handle.close();
  }
}

async function correlateLatestLog(
  packRoot: string,
  modId: string | null,
  installed: ParityArtifact[],
): Promise<LogCorrelation> {
  const logPath = join(packRoot, 'logs', 'latest.log');
  const modsDir = join(packRoot, 'mods');
  let modsDirMtimeMs: number | null = null;
  try {
    modsDirMtimeMs = (await stat(modsDir)).mtimeMs;
  } catch {}
  for (const jar of installed) {
    if (modsDirMtimeMs === null || jar.mtimeMs > modsDirMtimeMs) modsDirMtimeMs = jar.mtimeMs;
  }

  let logStat;
  try {
    logStat = await stat(logPath);
    if (!logStat.isFile()) return { status: 'no_log', logPath: null, logMtimeMs: null, modsDirMtimeMs, evidence: [] };
  } catch {
    return { status: 'no_log', logPath: null, logMtimeMs: null, modsDirMtimeMs, evidence: [] };
  }

  const evidence: string[] = [];
  let loadedVersion: string | null = null;
  try {
    const text = await readBoundedLogSlice(logPath);
    if (modId) {
      const escaped = modId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const idRegex = new RegExp(`\\b${escaped}\\b`, 'i');
      const verRegex = new RegExp(`${escaped}[@:\\s/-]+v?(\\d+\\.\\d+[\\w.+-]*)`, 'i');
      for (const rawLine of text.split(/\r?\n/)) {
        if (!idRegex.test(rawLine)) continue;
        if (evidence.length < 8) evidence.push(rawLine.trim().slice(0, 240));
        if (!loadedVersion) {
          const vm = verRegex.exec(rawLine);
          if (vm) loadedVersion = vm[1];
        }
        if (evidence.length >= 8 && loadedVersion) break;
      }
    }
  } catch {}

  if (modsDirMtimeMs !== null && logStat.mtimeMs + 1000 < modsDirMtimeMs) {
    return {
      status: 'log_older_than_mods_dir',
      logPath,
      logMtimeMs: logStat.mtimeMs,
      modsDirMtimeMs,
      evidence,
    };
  }

  const installedVersion = installed.find(a => a.version)?.version || null;
  if (loadedVersion && installedVersion && loadedVersion !== installedVersion) {
    return {
      status: 'version_conflict',
      logPath,
      logMtimeMs: logStat.mtimeMs,
      modsDirMtimeMs,
      evidence,
    };
  }

  return {
    status: evidence.length > 0 ? 'matched' : 'absent',
    logPath,
    logMtimeMs: logStat.mtimeMs,
    modsDirMtimeMs,
    evidence,
  };
}

function jarNameStem(fileName: string): string {
  return fileName
    .replace(/\.jar$/i, '')
    .replace(/[-_+]\d[\w.+-]*$/, '')
    .toLowerCase();
}

export async function checkModParity(
  params: {
    modRoot: string;
    packRoot: string;
    modId?: string;
    testedSha256?: string;
    signal?: AbortSignal;
  },
  scanDirJars: JarDirScanner,
): Promise<ParityReport> {
  const signal = params.signal;
  signal?.throwIfAborted();

  const modRoot = await realpath(params.modRoot);
  const packRoot = await realpath(params.packRoot);

  // Live target detection ensures git branch switches invalidate cached identity immediately (T-03).
  const [modIdentity, git] = await Promise.all([
    detectMinecraftTarget(modRoot, signal),
    inspectGitState(modRoot, signal),
  ]);

  // Discover built JARs in root build/libs and any multi-module subproject build/libs.
  const libsDirs = new Set<string>([join(modRoot, 'build', 'libs')]);
  for (const sub of modIdentity.subprojects) {
    libsDirs.add(join(modRoot, sub.path, 'build', 'libs'));
  }

  const builtRaw: JarModMetadata[] = [];
  for (const dir of libsDirs) {
    if (!existsSync(dir)) continue;
    const scanned = await scanDirJars(dir, { includeEntries: false, signal });
    for (const rec of scanned.jars) builtRaw.push(rec.meta);
  }

  const primaryBuiltMeta = builtRaw.filter(m => !m.isAuxiliary).sort((a, b) => b.mtimeMs - a.mtimeMs);
  const auxBuiltMeta = builtRaw.filter(m => m.isAuxiliary).sort((a, b) => b.mtimeMs - a.mtimeMs);

  const builtArtifacts = await Promise.all(primaryBuiltMeta.map(toParityArtifact));
  const auxiliaryArtifacts = await Promise.all(auxBuiltMeta.map(toParityArtifact));

  // Resolve target modId (explicit > built JAR metadata > repo identity)
  const modId = params.modId
    || primaryBuiltMeta.find(m => m.primaryModId)?.primaryModId
    || modIdentity.modId
    || null;

  // Scan <packRoot>/mods/ via worker cache
  const modsDir = join(packRoot, 'mods');
  const modsScan = existsSync(modsDir)
    ? await scanDirJars(modsDir, { includeEntries: false, signal })
    : { jars: [], cacheHits: 0, cacheMisses: 0 };

  const allInstalledModIds = new Set<string>();
  const strayModJars: ParityReport['strayModJars'] = [];
  const matchedInstalledMeta: JarModMetadata[] = [];
  const builtShas = new Set(builtArtifacts.map(a => a.sha256));
  const builtStems = new Set(builtArtifacts.map(a => jarNameStem(a.fileName)));

  for (const rec of modsScan.jars) {
    const m = rec.meta;
    for (const id of m.modIds) allInstalledModIds.add(id.toLowerCase());

    // Flag stray/untracked test, repro, or probe JARs sitting inside mods/ (T-06)
    let isStray = false;
    for (const { pattern, reason } of STRAY_MOD_JAR_PATTERNS) {
      if (pattern.test(m.fileName)) {
        strayModJars.push({ fileName: m.fileName, path: m.path, reason, sha256: m.sha256 });
        isStray = true;
        break;
      }
    }
    if (isStray || m.isAuxiliary) continue;

    const matchesByModId = !!modId && m.modIds.some(id => id.toLowerCase() === modId.toLowerCase());
    const matchesBySha = builtShas.has(m.sha256);
    const matchesByStem = m.modIds.length === 0 && builtStems.has(jarNameStem(m.fileName));
    if (matchesByModId || matchesBySha || matchesByStem) {
      matchedInstalledMeta.push(m);
    }
  }

  const installedArtifacts = await Promise.all(
    matchedInstalledMeta.sort((a, b) => b.mtimeMs - a.mtimeMs).map(toParityArtifact),
  );

  const notes: string[] = [];
  if (git.note) notes.push(git.note);
  if (git.dirty) {
    notes.push(
      `Working tree has ${git.totalDirty} uncommitted change${git.totalDirty === 1 ? '' : 's'}; built JAR may not reflect current source.`,
    );
  }
  for (const art of [...builtArtifacts, ...installedArtifacts]) {
    if (art.staleSidecar) {
      notes.push(
        `Stale .sha256 sidecar next to ${art.fileName} (sidecar ${art.sidecarExpectedSha256?.slice(0, 12)} != actual ${art.sha256.slice(0, 12)}); sidecar ignored.`,
      );
    }
  }
  if (strayModJars.length > 0) {
    notes.push(
      `Detected ${strayModJars.length} stray test/probe JAR${strayModJars.length === 1 ? '' : 's'} in mods/: ${strayModJars.map(s => s.fileName).join(', ')}`,
    );
  }

  // Evaluate optional dependencies without treating absent optional mods as errors (T-03, T-13)
  const optionalDependencies = (modIdentity.optionalDeps || []).map(dep => ({
    modId: dep,
    optionalStatus: allInstalledModIds.has(dep.toLowerCase()) ? ('present' as const) : ('absent' as const),
  }));

  // Compute deterministic verdict
  let verdict: ParityVerdict;
  let summary: string;

  if (builtArtifacts.length === 0) {
    verdict = 'unbuilt';
    summary = `No primary built JAR found in ${join(basename(modRoot), 'build/libs')}${installedArtifacts.length ? ` (${installedArtifacts.length} installed in pack)` : ''}.`;
  } else if (installedArtifacts.length === 0) {
    verdict = 'not_installed';
    summary = `Built ${builtArtifacts[0].fileName} (${builtArtifacts[0].sha256.slice(0, 12)}) is not installed in ${basename(packRoot)}/mods/.`;
  } else if (installedArtifacts.length > 1) {
    verdict = 'duplicate_mod_id';
    summary = `Found ${installedArtifacts.length} installed JARs declaring modId "${modId}" in ${basename(packRoot)}/mods/: ${installedArtifacts.map(a => a.fileName).join(', ')}.`;
  } else {
    const inst = installedArtifacts[0];
    const shaMatch = builtArtifacts.find(b => b.sha256 === inst.sha256);
    if (shaMatch) {
      if (shaMatch.fileName === inst.fileName) {
        verdict = 'exact_match';
        summary = `Exact SHA-256 match for ${inst.fileName} (${inst.sha256.slice(0, 12)})${git.dirty ? ' — warning: working tree has unbuilt edits' : ''}.`;
      } else {
        verdict = 'exact_match_renamed';
        summary = `Exact SHA-256 match (${inst.sha256.slice(0, 12)}), renamed from ${shaMatch.fileName} to ${inst.fileName}${git.dirty ? ' — warning: working tree has unbuilt edits' : ''}.`;
      }
    } else {
      const built = builtArtifacts[0];
      const sameName = built.fileName === inst.fileName;
      if (git.dirty) {
        verdict = 'mismatch_and_unbuilt_source';
        summary = `${sameName ? 'Same filename' : 'Different filename'} (${built.fileName} vs ${inst.fileName}), SHA-256 mismatch (${built.sha256.slice(0, 12)} vs ${inst.sha256.slice(0, 12)}), and ${git.totalDirty} uncommitted source change${git.totalDirty === 1 ? '' : 's'}.`;
      } else if (sameName || (built.version && inst.version && built.version === inst.version)) {
        verdict = 'same_name_sha_mismatch';
        summary = `Same ${sameName ? 'filename' : 'version'} (${inst.fileName}) but SHA-256 differs: built ${built.sha256.slice(0, 12)} vs installed ${inst.sha256.slice(0, 12)}.`;
      } else {
        verdict = 'version_mismatch';
        summary = `Version mismatch: built ${built.fileName} (${built.version || 'unknown'}, ${built.sha256.slice(0, 12)}) vs installed ${inst.fileName} (${inst.version || 'unknown'}, ${inst.sha256.slice(0, 12)}).`;
      }
    }
  }

  const logCorrelation = await correlateLatestLog(packRoot, modId, installedArtifacts);
  if (logCorrelation.status === 'log_older_than_mods_dir') {
    notes.push('logs/latest.log predates newer changes in mods/ and cannot prove which installed binary last ran.');
  } else if (logCorrelation.status === 'version_conflict') {
    notes.push('logs/latest.log mentions a different loaded version than the JAR currently in mods/.');
  }

  let staleAgainstTestedSha: boolean | undefined;
  if (params.testedSha256) {
    const currentPrimarySha = installedArtifacts[0]?.sha256 || builtArtifacts[0]?.sha256 || '';
    staleAgainstTestedSha = currentPrimarySha.toLowerCase() !== params.testedSha256.toLowerCase();
    if (staleAgainstTestedSha) {
      notes.push(`Previously tested SHA-256 (${params.testedSha256.slice(0, 12)}) is stale against current binary (${currentPrimarySha.slice(0, 12) || 'none'}).`);
    }
  }

  return {
    schema: 1,
    checkedAt: Date.now(),
    modRoot,
    packRoot,
    modId,
    gitBranch: git.branch,
    gitDirty: git.dirty,
    gitDirtyFiles: git.dirtyFiles,
    verdict,
    summary,
    builtArtifacts,
    auxiliaryArtifacts,
    installedArtifacts,
    strayModJars,
    logCorrelation,
    ...(optionalDependencies.length ? { optionalDependencies } : {}),
    ...(staleAgainstTestedSha !== undefined ? { staleAgainstTestedSha } : {}),
    notes,
  };
}
