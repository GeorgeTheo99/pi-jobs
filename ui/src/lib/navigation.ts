import { CalendarClock, Folders, Inbox, ListChecks, Settings, Users } from "lucide-react";

export const workspace = [
  { to: "/work", label: "Work", icon: ListChecks },
  { to: "/inbox", label: "Inbox", icon: Inbox },
  { to: "/projects", label: "Projects", icon: Folders },
  { to: "/jobs", label: "Tasks", icon: CalendarClock },
  { to: "/team", label: "Agents", icon: Users },
];
export const settings = { to: "/settings", label: "Settings", icon: Settings };
export const workPages = [
  { to: "/outcomes", label: "Outcomes" },
  { to: "/runs", label: "History" },
  { to: "/sessions", label: "Sessions" },
  { to: "/factory", label: "Factory" },
];
