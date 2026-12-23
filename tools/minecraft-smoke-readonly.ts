#!/usr/bin/env node
/**
 * Strictly read-only CLI smoke inspection tool for PAL for Minecraft (WP-1.5).
 *
 * Uses a disposable temporary state directory in `os.tmpdir()` (deleted on exit) so it NEVER
 * modifies `~/.local/state/pal-mc`, `~/.local/state/pal`, `~/.local/state/cere`, the inspected
 * mod repository, or the inspected modpack instance.
 *
 * Usage:
 *   node tools/minecraft-smoke-readonly.ts --mod <modRepoPath> --pack <packInstancePath> [--resource <resourceId>]
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Core } from '../broker/core.ts';
import { Store } from '../broker/store.ts';

function parseArgs(argv: string[]) {
  const out: { mod?: string; pack?: string; resource?: string } = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mod' && argv[i + 1]) out.mod = argv[++i];
    else if (a === '--pack' && argv[i + 1]) out.pack = argv[++i];
    else if (a === '--resource' && argv[i + 1]) out.resource = argv[++i];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (!args.mod || !args.pack) {
  console.error('Usage: node tools/minecraft-smoke-readonly.ts --mod <modRepo> --pack <packInstance> [--resource <id>]');
  process.exit(2);
}

const tempState = mkdtempSync(join(tmpdir(), 'pal-mc-smoke-'));
const store = new Store(tempState);
const core = new Core(store);

try {
  const modId = await core.minecraft.detect(args.mod);
  const packId = await core.minecraft.detect(args.pack);
  const parity = await core.minecraft.checkParity({ modRoot: args.mod, packRoot: args.pack });
  const resource = args.resource
    ? await core.minecraft.resolveResource({ targetRoot: args.pack, resourceId: args.resource, modRoot: args.mod })
    : undefined;

  const output = {
    readOnly: true,
    modIdentity: {
      kind: modId.kind,
      loader: modId.loader,
      loaderVersion: modId.loaderVersion,
      mcVersion: modId.mcVersion,
      modId: modId.modId,
      version: modId.version,
      javaVersion: modId.javaVersion,
      confidence: modId.confidence,
    },
    packIdentity: {
      kind: packId.kind,
      loader: packId.loader,
      loaderVersion: packId.loaderVersion,
      mcVersion: packId.mcVersion,
      displayName: packId.displayName,
      confidence: packId.confidence,
    },
    parity: {
      verdict: parity.verdict,
      summary: parity.summary,
      gitBranch: parity.gitBranch,
      gitDirty: parity.gitDirty,
      gitDirtyCount: parity.gitDirtyFiles.length,
      builtArtifacts: parity.builtArtifacts.map(a => ({ fileName: a.fileName, sha256: a.sha256, version: a.version, staleSidecar: a.staleSidecar })),
      installedArtifacts: parity.installedArtifacts.map(a => ({ fileName: a.fileName, sha256: a.sha256, version: a.version, staleSidecar: a.staleSidecar })),
      auxiliaryCount: parity.auxiliaryArtifacts.length,
      strayModJars: parity.strayModJars,
      logCorrelation: {
        status: parity.logCorrelation.status,
        evidenceCount: parity.logCorrelation.evidence.length,
      },
      notes: parity.notes,
    },
    ...(resource ? {
      resource: {
        normalizedPath: resource.normalizedPath,
        semantics: resource.semantics,
        orderSource: resource.orderSource,
        confidence: resource.confidence,
        winner: resource.winner ? { sourceKind: resource.winner.sourceKind, sourceName: resource.winner.sourceName } : null,
        layerCount: resource.layers.length,
        programmaticHooks: resource.programmaticHooks,
        runtimeCheckHint: resource.runtimeCheckHint,
      },
    } : {}),
  };

  console.log(JSON.stringify(output, null, 2));
} finally {
  await core.close();
  rmSync(tempState, { recursive: true, force: true });
}
