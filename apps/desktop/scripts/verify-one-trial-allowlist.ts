/**
 * Read-only local verifier for Mousa One strict 6-track trial allowlist (`mousa-one-trial-allowlist.v1.json`).
 *
 * Security & privacy invariants:
 * - Uses the EXACT production `createOneTrialAllowlistController` / `parseAndValidateOneTrialAllowlistJson` logic.
 * - NEVER outputs song titles, file paths, track UUIDs, asset IDs, recording IDs, or individual audio hashes.
 * - Emits ONLY anonymous structural verification status and the canonical `policySha256` commitment so Codex
 *   and operators can independently verify the 6-track lock before pairing 706.
 *
 * Usage:
 *   node --import tsx apps/desktop/scripts/verify-one-trial-allowlist.ts --file <path> [--dataset <datasetId>]
 */
import {
  createOneTrialAllowlistController,
  ONE_TRIAL_ALLOWLIST_FILENAME,
} from '../../../packages/bridge-core/src/mobile/one-trial-allowlist.js';

function parseArgs(argv: readonly string[]): { filePath: string | null; datasetId: string | null } {
  let filePath: string | null = null;
  let datasetId: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--file' && argv[i + 1]) {
      filePath = argv[++i]!;
    } else if (arg === '--dataset' && argv[i + 1]) {
      datasetId = argv[++i]!;
    }
  }
  return { filePath, datasetId };
}

const { filePath, datasetId } = parseArgs(process.argv.slice(2));
if (!filePath) {
  console.error(
    `Usage: node --import tsx apps/desktop/scripts/verify-one-trial-allowlist.ts --file <path/to/${ONE_TRIAL_ALLOWLIST_FILENAME}> [--dataset <datasetId>]`,
  );
  process.exit(2);
}

const controller = createOneTrialAllowlistController({
  explicitFilePath: filePath,
  writeStatusSnapshot: false,
});

const result = controller.evaluate(datasetId);
const output =
  result.state === 'active'
    ? {
        ok: true,
        state: result.state,
        mode: result.summary.mode,
        datasetMatched: datasetId === null ? 'not_checked' : true,
        maxEntries: result.summary.maxEntries,
        entryCount: result.summary.entryCount,
        policySha256: result.summary.policySha256,
        writeProtected: result.summary.writeProtected,
        autoHeartSyncBlocked: result.summary.autoHeartSyncBlocked,
      }
    : {
        ok: false,
        state: result.state,
        failClosed: result.state === 'invalid_fail_closed',
        reason: result.state === 'invalid_fail_closed' ? result.reason : 'not_active',
        summary: result.summary,
      };

process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
process.exit(output.ok ? 0 : 1);
