import { CalendarClock, Inbox, Settings, Users } from "lucide-react";

export const workspace = [
  { to: "/inbox", label: "Inbox", icon: Inbox },
  { to: "/team", label: "Agents", icon: Users },
  { to: "/jobs", label: "Jobs", icon: CalendarClock },
];

export const settings = { to: "/settings", label: "Settings", icon: Settings };

export type SubPage = { to: string; label: string; match?: string };

export const inboxPages: SubPage[] = [
  { to: "/inbox", label: "Needs you" },
  { to: "/work", label: "Work" },
  { to: "/outcomes", label: "Outcomes" },
  { to: "/runs", label: "Runs" },
  { to: "/sessions", label: "Sessions" },
];

export const jobPages: SubPage[] = [
  { to: "/jobs", label: "All jobs" },
  { to: "/factory?stage=Connections", match: "/factory", label: "Connections" },
];

export const teamPages: SubPage[] = [
  { to: "/team", label: "Agents" },
  { to: "/projects", label: "Projects" },
];

export const quickPages = [
  { to: "/work", label: "Work" },
  { to: "/outcomes", label: "Outcomes" },
  { to: "/runs", label: "Runs" },
  { to: "/sessions", label: "Sessions" },
  { to: "/projects", label: "Projects" },
  { to: "/factory", label: "Factory" },
];
