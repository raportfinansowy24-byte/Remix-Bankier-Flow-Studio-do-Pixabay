import { createHash } from 'node:crypto';

interface KeyEntry {
  order: number;
  envName: string;
  projectEnvName: string;
  length: number;
  hashPrefix: string;
  duplicateOf: string | null;
  projectId: string | null;
  projectGroupLabel: string | null;
}

function normalizeSecret(raw: string | undefined): string {
  return String(raw ?? '')
    .trim()
    .replace(/^['"]+|['"]+$/g, '')
    .trim();
}

function hashFingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 10);
}

function main(): void {
  const candidates: Array<{ order: number; envName: string; raw: string | undefined }> = [];

  for (const [envName, raw] of Object.entries(process.env)) {
    if (envName === 'GEMINI_API_KEY') {
      candidates.push({ order: 1, envName, raw });
      continue;
    }
    const match = envName.match(/^GEMINI_API_KEY_(\d+)$/);
    if (match) {
      candidates.push({ order: Number(match[1]), envName, raw });
    }
  }

  candidates.sort((a, b) => a.order - b.order || a.envName.localeCompare(b.envName));

  const seenFingerprints = new Map<string, string>();
  const projectGroupLabels = new Map<string, string>();
  const projectGroupMembers = new Map<string, string[]>();
  const entries: KeyEntry[] = [];

  for (const candidate of candidates) {
    const value = normalizeSecret(candidate.raw);
    if (!value) continue;

    const projectEnvName = candidate.envName.replace(/^GEMINI_API_KEY/, 'GEMINI_PROJECT_ID');
    const projectId = normalizeSecret(process.env[projectEnvName]) || null;
    const hashPrefix = hashFingerprint(value);
    const duplicateOf = seenFingerprints.get(hashPrefix) ?? null;
    if (!duplicateOf) {
      seenFingerprints.set(hashPrefix, candidate.envName);
    }

    let projectGroupLabel: string | null = null;
    if (projectId) {
      const normalizedProject = projectId.toLowerCase();
      if (!projectGroupLabels.has(normalizedProject)) {
        projectGroupLabels.set(normalizedProject, `project-group-${projectGroupLabels.size + 1}`);
      }
      projectGroupLabel = projectGroupLabels.get(normalizedProject) ?? null;
      if (!duplicateOf && projectGroupLabel) {
        const members = projectGroupMembers.get(projectGroupLabel) ?? [];
        members.push(candidate.envName);
        projectGroupMembers.set(projectGroupLabel, members);
      }
    }

    entries.push({
      order: candidate.order,
      envName: candidate.envName,
      projectEnvName,
      length: value.length,
      hashPrefix,
      duplicateOf,
      projectId,
      projectGroupLabel,
    });
  }

  if (entries.length === 0) {
    console.log('No non-empty GEMINI_API_KEY / GEMINI_API_KEY_<N> variables found in process.env.');
    process.exitCode = 1;
    return;
  }

  console.log('Gemini API key configuration check (raw keys are never printed):');
  for (const entry of entries) {
    const parts = [
      `len=${entry.length}`,
      `sha256=${entry.hashPrefix}`,
      entry.duplicateOf ? `DUPLICATE_OF=${entry.duplicateOf}` : 'unique',
      entry.projectId
        ? `${entry.projectEnvName}=set (${entry.projectGroupLabel})`
        : `${entry.projectEnvName}=unset (isolated per key)`,
    ];
    console.log(`- ${entry.envName}: ${parts.join(' | ')}`);
  }

  const duplicates = entries.filter((entry) => entry.duplicateOf !== null);
  const uniqueEntries = entries.filter((entry) => entry.duplicateOf === null);
  const mappedCount = uniqueEntries.filter((entry) => entry.projectId !== null).length;
  const unmappedCount = uniqueEntries.length - mappedCount;
  const sharedProjects = [...projectGroupMembers.entries()].filter(([, members]) => members.length > 1);
  const quotaGroupIds = new Set(
    uniqueEntries.map((entry) =>
      entry.projectId ? `project:${entry.projectId.toLowerCase()}` : `unmapped:${entry.envName}`,
    ),
  );

  console.log('');
  console.log(
    `Summary: total=${entries.length}, unique=${uniqueEntries.length}, duplicates=${duplicates.length}, mapped=${mappedCount}, unmapped=${unmappedCount}, effectiveQuotaGroups=${quotaGroupIds.size}`,
  );

  if (sharedProjects.length > 0) {
    console.log('Configured shared project groups:');
    for (const [label, members] of sharedProjects) {
      console.log(`- ${label}: ${members.join(', ')}`);
    }
  }

  if (duplicates.length > 0) {
    console.log('Action required: remove duplicate key values before relying on failover capacity.');
    process.exitCode = 1;
  }

  console.log('');
  console.log(
    'Note: The Gemini API does not expose Google Cloud Project IDs from an API key alone. Confirm distinct projects in https://aistudio.google.com/apikey for each Google account.',
  );
}

async function runCli(): Promise<void> {
  main();
  const args = process.argv.slice(2);
  if (!args.includes('--probe')) return;

  const { formatDiagnosticProbeReport, runGeminiDiagnosticsProbe } = await import(
    '../server/geminiDiagnostics.ts'
  );
  const modelArg = args.find((a) => a.startsWith('--models='));
  const scopeArg = args.find((a) => a.startsWith('--scopes='));
  const models = modelArg
    ? modelArg.slice('--models='.length).split(',').map((s) => s.trim()).filter(Boolean)
    : undefined;
  const scopes = scopeArg
    ? (scopeArg
        .slice('--scopes='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean) as Array<'standard' | 'search'>)
    : undefined;

  console.log('');
  console.log('Running manual --probe diagnostics (no raw keys printed)...');
  const outcome = await runGeminiDiagnosticsProbe({
    models,
    scopes,
    triggeredBy: 'cli:--probe',
  });
  console.log(formatDiagnosticProbeReport(outcome.run, outcome.results));
  if (outcome.persistenceError) {
    console.warn(`Persistence warning: ${outcome.persistenceError}`);
  }
}

void runCli().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
