/** Team configuration references existing launchers and jobs. It cannot create either. */
export interface Product { key: string; name: string; brief: string }
export type Communication = "none" | "owner" | "agents" | "both";
export interface AgentPermissions { messages: Communication; approve: boolean; release: boolean }
export const noPermissions: Readonly<AgentPermissions> = { messages: "none", approve: false, release: false };
export function ownerChannel(messages: Communication) { return messages === "owner" || messages === "both"; }
export function peerChannel(messages: Communication) { return messages === "agents" || messages === "both"; }
export interface Profile {
  key: string; name: string; remit: string; launcher: string; products: string[];
  /** Omitted on older profiles: no delegated decisions or messaging. */
  permissions?: AgentPermissions;
}
export interface AgentChannel { key: string; name: string; latest: number; waiting: boolean }
/** null is a general assignment, never a wildcard for all projects. */
export interface Assignment { profile: string; product: string | null }
export interface TeamConfig {
  schemaVersion: 1;
  /** The built-in Manager always answers the owner. Peer messages are opt-in. */
  managerPeers?: boolean;
  products: Product[];
  profiles: Profile[];
  jobs: (Assignment & { jobId: number })[];
}
export interface TeamView { config: TeamConfig; revision: string; hasTerminal?: boolean }
export interface TeamPreview extends TeamView { changes: string[]; applied: boolean }
export interface ProfileRef extends Assignment {
  /** Display snapshot only. Decisions must check the current registry and revocation epoch. */
  permissions?: AgentPermissions;
  profileName: string;
  productName: string | null;
  launcher: string;
  version: number;
  scope: string;
}
export interface SessionProfile extends ProfileRef { topic?: string }
