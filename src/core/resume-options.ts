export const resumeFields = ['MinResumePct', 'MaxResumePct', 'MinResumeDurationSeconds'] as const;
export type ResumeOptions = Partial<Record<typeof resumeFields[number], number>>;
export const resumeDefaults = Object.freeze({ MinResumePct: 5, MaxResumePct: 90, MinResumeDurationSeconds: 300 });

export function resumeOverrides(options?: ResumeOptions | null) {
  const result: ResumeOptions = {};
  for (const key of resumeFields) {
    const value = options?.[key];
    if (value != null) result[key] = value;
  }
  return result;
}

export function invalidResumeField(options: ResumeOptions, serverOptions?: ResumeOptions) {
  for (const key of resumeFields) {
    const value = options[key];
    if (value != null && (!Number.isInteger(value) || value < 0 || value > (key === 'MinResumeDurationSeconds' ? 2147483647 : 100))) return key;
  }
  if ((options.MinResumePct != null || options.MaxResumePct != null)
    && (options.MinResumePct ?? serverOptions?.MinResumePct ?? resumeDefaults.MinResumePct)
      > (options.MaxResumePct ?? serverOptions?.MaxResumePct ?? resumeDefaults.MaxResumePct)) return 'MinResumePct';
}
