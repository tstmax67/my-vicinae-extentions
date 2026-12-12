export interface Preferences {
  accountsFile: string;
}

export type Value = string | Block | Value[];

export interface Block {
  [key: string]: Value;
}

export type Vault = Record<string, Block[]>;
