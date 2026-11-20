import { projectProblemTrace } from './http-body-projection.ts';

// Older filter controls recorded a limited summary with no root trace field.
// This does not compare trace presence or the complete HTTP response. Keep the
// original response separately; full wire comparisons must not use this view.
export function projectProblemSummary(body: unknown, status: number): unknown {
  const projected = projectProblemTrace(body, status);
  if (projected === body || typeof projected !== 'object' || projected === null) return body;
  const summary: Record<string, unknown> = { ...projected };
  delete summary.traceId;
  return summary;
}
