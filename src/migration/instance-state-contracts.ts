export type StateFileMode = number | null;
export interface StateFileEvidence {
  bytes: string;
  mode: StateFileMode;
  modifiedAt: string;
  sha256: string;
}

export type StateGenerationCandidate = { label: string; path: string; modifiedAt: string | null } & (
  | { kind: 'directory'; mode?: StateFileMode }
  | ({ kind: 'file' } & Omit<StateFileEvidence, 'modifiedAt'>)
);
export type StateGenerationRecord = StateGenerationCandidate & { modifiedAt: string };

interface Sha256Generation { algorithm: 'sha256'; digest: string }
export interface StateGeneration extends Sha256Generation {
  rootCount: number;
  directoryCount: number;
  fileCount: number;
  bytes: string;
}

export type DatabaseFileRole = 'sqlite' | 'wal' | 'shm';
export type DatabaseFileEvidence = StateFileEvidence & { role: DatabaseFileRole };
export interface DatabaseGeneration extends Sha256Generation {
  files: DatabaseFileEvidence[];
}

export type InstanceRoots = Record<'data' | 'config' | 'cache' | 'log', string>
  & Partial<Record<'metadata-external' | 'cache-external', string>>;
export type ControlEntry = { name: string; kind: 'state-root'; root: string } |
  { name: 'mediamanager-state.json'; kind: 'restored-state' };
export interface ControlGeneration extends Sha256Generation {
  inventory: ControlEntry[];
  restoredState: Omit<StateFileEvidence, 'mode'> | null;
}

export interface StatePathBinding {
  configured: boolean;
  root: string;
  relativePath: string;
}

export type CriticalFiles = Record<'systemConfiguration' | 'networkConfiguration' | 'serverIdentity', string>;
export interface InstanceState {
  kind: 'jellyfin-instance-state';
  instanceRoot: string;
  identity: Sha256Generation & {
    serverId: string;
    criticalFiles: CriticalFiles;
    databaseGeneration: DatabaseGeneration;
    controlGeneration: ControlGeneration;
    stateGeneration: StateGeneration;
  };
  paths: Record<'programData' | 'configuration' | 'defaultMetadata' | 'metadata' | 'defaultCache' | 'cache' | 'log' | 'sqlite', string>;
  pathBindings: { metadata: StatePathBinding; cache: StatePathBinding };
  roots: InstanceRoots;
}
