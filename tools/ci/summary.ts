interface Exclusion {
  path: string;
  reasons: { code: string; service?: string; tool?: string }[];
}
interface SummaryScope {
  platform: string;
  discovered: readonly string[];
  selected: readonly string[];
  excluded: Exclusion[];
  impact: { mode: string; event?: string | null; baseSha?: string | null; headSha?: string | null;
    fallbackReasons: { code: string; path?: string; consumer?: string; detail?: string }[] };
  sharding?: { index: number; total: number } | null;
  releasePair?: boolean;
  profile?: string;
  currentReleaseInputReady?: boolean | null;
  changeRelatedExclusions?: Exclusion[];
  infrastructureErrors: { code: string; filename?: string; detail?: string }[];
}
interface SummaryResult {
  outcome: string;
  shardPairAcceptance?: boolean;
  rounds?: { index: number; verified: boolean; counts?: { pass?: number } }[];
}

const reasons = (record: Exclusion) => [...new Set(record.reasons.map(reason =>
  [reason.code, reason.service ?? reason.tool].filter(Boolean).join(': ')))].join(', ').slice(0, 300).replaceAll('|', '\\|');

export function ciSummary(scope: SummaryScope, result: SummaryResult) {
  const lines = ['## Cross-platform CI validation', '',
    `Platform: ${scope.platform}. Discovered: **${scope.discovered.length}**. Selected: **${scope.selected.length}**. Excluded: **${scope.excluded.length}**.`, '',
    `Selection mode: **${scope.impact.mode}**. Event: ${scope.impact.event ?? 'local/manual'}.`, '',
    ...(scope.sharding ? [`Shard: **${scope.sharding.index}/${scope.sharding.total}**; all shard scopes retain the same available-file manifest.`, ''] : []),
    ...(scope.impact.baseSha ? [`Comparison: \`${scope.impact.baseSha}\` → \`${scope.impact.headSha}\`.`, ''] : []),
    ...(scope.impact.fallbackReasons.length ? ['Automatic narrowing fell back to all available tests:', '',
      ...scope.impact.fallbackReasons.slice(0, 12).map(reason => `- ${reason.code}: ${String(reason.path ?? reason.consumer ?? reason.detail ?? '').replaceAll('\n', ' ').slice(0, 240)}`),
      ...(scope.impact.fallbackReasons.length > 12 ? ['- Further comparison details are in impact.json.'] : []), ''] : []),
    ...(scope.impact.mode === 'not-applicable' ? ['No tests executed: every changed file is on the documentation allowlist and has no declared consumer.', ''] : []),
    `Outcome: **${result.outcome}**. ${scope.releasePair
      ? `This shard pair verified: **${result.shardPairAcceptance === true}**. Full acceptance requires all fifteen shard artifacts and complete disjoint coverage on every platform; release acceptance remains false.`
      : scope.profile === 'full'
      ? 'The strict full profile retains every discovered test. Release acceptance still requires two independent runs of the same candidate and current release inputs.'
      : 'This is an explicit available-input subset; release full-profile acceptance remains separate.'}`, '',
    `Current release inputs ready: **${scope.currentReleaseInputReady === true}**.`, '',
    'All selected tests retain the strict zero-failure, zero-skip, registration and unchanged-current-input gates. Test failures never change selection.', ''];
  const related = scope.changeRelatedExclusions ?? [];
  if (related.length) {
    lines.push('### Changed inputs with unavailable test consumers', '', '| Test | Dependency reason |', '| --- | --- |',
      ...related.slice(0, 20).map(record => `| ${record.path} | ${reasons(record)} |`), '');
    if (related.length > 20) lines.push(`All ${related.length} unavailable consumers are listed in scope.json.`, '');
  }
  lines.push('### Excluded files', '', '| Test | Dependency or scope reason |', '| --- | --- |');
  for (const record of scope.excluded) lines.push(`| ${record.path} | ${reasons(record)} |`);
  if (!scope.excluded.length) lines.push('| None | All discovered test files selected |');
  if (scope.infrastructureErrors.length) lines.push('', '### Infrastructure errors', '',
    ...scope.infrastructureErrors.slice(0, 20).map(error => `- ${error.code}: ${String(error.filename ?? '').slice(0, 240)}`));
  if (scope.releasePair) {
    lines.push('', '### Independent strict full runs', '', '| Run | Verified | Passed tests | Evidence directory |', '| --- | --- | --- | --- |');
    for (const round of result.rounds ?? []) lines.push(`| ${round.index} | ${round.verified} | ${round.counts?.pass ?? 'Unavailable'} | strict-full-${round.index} |`);
    if (!result.rounds?.length) lines.push('| None | false | 0 | Shared input preflight did not complete |');
    lines.push('', 'The same protected current release input identity is required across the preflight and both runs.');
  }
  lines.push('', 'Complete dependency ownership, paths and errors are preserved in the scope.json artifact.');
  return lines.join('\n') + '\n';
}
