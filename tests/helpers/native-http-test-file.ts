import type { TestContext } from 'node:test';
import { declareFileTestResource } from './file-test-resource.ts';

/** Admit the actual HTTP port before business timers and retain it through file cleanup. */
export function declareNativeHttpTestFile({ enabled, port = 19000 }: { enabled: boolean; port?: number }) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new RangeError('A Native HTTP file requires a valid loopback port.');
  const resource = declareFileTestResource(port === 19000 ? 'native-filter-http-ports' : `native-http-${port}`, { enabled });
  return <T>(operation: (context: TestContext, port: number) => T | Promise<T>) => (context: TestContext) => resource.run(() => operation(context, port), { signal: context.signal });
}
