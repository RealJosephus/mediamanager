export interface FileIdentity {
  bytes: number;
  sha256: string;
}

export interface MaterialPin extends FileIdentity {
  path: string;
}

export interface CargoPackage {
  name: string;
  version: string;
  source: string | null;
  checksum: string | null;
}

export interface SelectedCargoPackage extends CargoPackage {
  supplied?: string;
  suppliedBy?: string;
  catalog?: string;
  url?: string;
  acquired?: string;
  bytes?: number;
}

export interface CargoCatalog {
  crates: Array<{ name: string; version: string; archive: MaterialPin }>;
}

export interface CargoGraphReceipt {
  candidate: { commit: string; tree: string };
  target: string;
  package: string;
  features: string[];
  inputs?: MaterialPin[];
  completed: boolean;
  scope: string;
  cargo?: string;
  rustc?: string;
  selected?: SelectedCargoPackage[];
}
