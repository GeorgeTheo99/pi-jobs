/** Team configuration references existing launchers and jobs. It cannot create either. */
export interface Product { key: string; name: string; brief: string }
export type Communication = "none" | "owner" | "agents" | "both";
export interface AgentPermissions { messages: Communication; approve: boolean; release: boolean }
export const noPermissions: Readonly<AgentPermissions> = { messages: "none", approve: false, release: false };
export function ownerChannel(messages: Communication) { return messages === "owner" || messages === "both"; }
export function peerChannel(messages: Communication) { return messages === "agents" || messages === "both"; }
export interface Profile {
  key: string; name: string; remit: string; launcher: string; products: string[];
  /** Repo agents use a reviewed checkout. Specialists have their own state directory. */
  repoPath?: string;
  /** Opt-in unattended work; neither setting confers decision or release rights. */
  wakeOnEvents?: boolean;
  heartbeatMinutes?: number;
  /** Omitted on older profiles: no delegated decisions or messaging. */
  permissions?: AgentPermissions;
}
export interface AgentBackground {
  running: boolean; pending: number; lastAt?: number; nextAt?: number; error?: string;
}
export interface AgentChannel {
  background?: AgentBackground;
  key: string; name: string; latest: number; waiting: boolean; busy?: boolean; unread?: number; question?: string;
  questionBinding?: string;
}
export interface AgentMail {
  relatedRun?: number;
  key: string; name: string; id: number; at: number; text: string;
  role: "assistant" | "notification" | "report" | "notice"; read: boolean;
}
export interface AgentMailPage { messages: AgentMail[]; hasEarlier: boolean; nextBefore?: number }
/** null is a general assignment, never a wildcard for all projects. */
export interface Assignment { profile: string; product: string | null }

/** A project task uses its existing job for execution. Never infer one from a name or folder. */
export function isManualTask(job: {
  kind: string; schedule: string | null; watchCommand: string | null; webhookToken: string | null;
  feedback?: boolean; archived?: boolean;
}): boolean {
  return job.kind === "agent" && job.schedule === null && job.watchCommand === null && job.webhookToken === null &&
    !job.feedback && !job.archived;
}

export interface TeamConfig {
  schemaVersion: 1;
  /** Display name only; the coordinator keeps its @manager identity and conversation. */
  managerName?: string;
  /** Main Chat always answers the owner. Peer messages are opt-in. */
  managerPeers?: boolean;
  products: Product[];
  profiles: Profile[];
  jobs: (Assignment & { jobId: number })[];
}
export const DEFAULT_MANAGER_NAME = "Main Chat";
export function managerName(config: TeamConfig): string {
  return config.managerName ?? DEFAULT_MANAGER_NAME;
}
export interface TeamView { config: TeamConfig; revision: string; hasTerminal?: boolean; unavailableHomes?: string[] }
export interface TeamPreview extends TeamView { changes: string[]; applied: boolean }
export interface ProfileRef extends Assignment {
  repoPath?: string;
  /** Local checkout identity, never accepted from a team import. */
  repoIdentity?: string;
  /** Display snapshot only. Decisions must check the current registry and revocation epoch. */
  permissions?: AgentPermissions;
  profileName: string;
  productName: string | null;
  launcher: string;
  version: number;
  scope: string;
}
export interface SessionProfile extends ProfileRef { topic?: string }
