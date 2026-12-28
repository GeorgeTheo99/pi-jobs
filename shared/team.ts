/** Team configuration references existing launchers and jobs. It cannot create either. */
export interface Product { key: string; name: string; brief: string }
export interface Profile { key: string; name: string; remit: string; launcher: string; products: string[] }
export interface Assignment { profile: string; product: string }
export interface TeamConfig {
  schemaVersion: 1;
  products: Product[];
  profiles: Profile[];
  jobs: (Assignment & { jobId: number })[];
}
export interface TeamView { config: TeamConfig; revision: string; hasTerminal?: boolean }
export interface TeamPreview extends TeamView { changes: string[]; applied: boolean }
export interface ProfileRef extends Assignment {
  profileName: string;
  productName: string;
  launcher: string;
  version: number;
  scope: string;
}
export interface SessionProfile extends ProfileRef { topic?: string }
