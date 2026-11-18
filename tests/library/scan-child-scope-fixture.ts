// Controlled native lifecycle fixtures use finite arrays instead of SQL.
export function scanChildScope<Child>(host: { getChildren: (arg: unknown) => Iterable<Child> | PromiseLike<Iterable<Child>>; deleteCollections: (arg: unknown[]) => unknown }) {
  return async <Result>(parent: unknown, operation: (arg: { pages: () => AsyncIterable<readonly Child[]>; markForDeletion: (id: unknown) => Promise<void>; deleteMarked: () => Promise<void> }) => Result) => {
    const captured = [...(await host.getChildren(parent))], missing: unknown[] = [];
    return operation({
      async *pages() {
        for (let offset = 0; offset < captured.length; offset += 128) yield captured.slice(offset, offset + 128);
      },
      async markForDeletion(id: unknown) { missing.push(id); },
      async deleteMarked() { if (missing.length) await host.deleteCollections(missing); }
    });
  };
}
