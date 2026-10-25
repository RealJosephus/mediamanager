export interface SourceDependencies {
  path: string;
  imports?: readonly string[];
  unresolvedImports?: readonly unknown[];
}

export function dependencyClosure<Entry extends SourceDependencies>(dependencies: { entries: readonly Entry[] }, selected: readonly string[]) {
  const byPath = new Map(dependencies.entries.map(entry => [entry.path, entry]));
  const pending = [...selected];
  const paths = new Set<string>();
  while (pending.length) {
    const filename = pending.pop()!;
    if (paths.has(filename)) continue;
    const entry = byPath.get(filename);
    if (!entry) throw new Error(`Dependency inventory does not contain selected or imported source: ${filename}.`);
    if (entry.unresolvedImports?.length) {
      throw new Error(`Dependency inventory cannot resolve imports for ${filename}: ${JSON.stringify(entry.unresolvedImports)}.`);
    }
    paths.add(filename);
    for (const imported of entry.imports || []) pending.push(imported);
  }
  return dependencies.entries.filter(entry => paths.has(entry.path));
}
