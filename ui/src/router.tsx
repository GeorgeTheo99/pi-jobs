import { createBrowserRouter } from "react-router-dom";
import { AuthGate } from "./components/AuthGate";
import { Layout } from "./components/Layout";
import { ChatPage, ChatsPage } from "./pages/ChatPage";
import { InboxPage } from "./pages/InboxPage";
import { JobPage } from "./pages/JobPage";
import { JobsPage } from "./pages/JobsPage";
import { ManagerPage } from "./pages/ManagerPage";
import { NotFound } from "./pages/NotFound";
import { ItemPage } from "./pages/item/ItemPage";
import { RunsPage } from "./pages/RunsPage";
import { WorkPage } from "./pages/WorkPage";
import { ProjectsPage, TeamPage } from "./pages/TeamPage";
import { SessionsPage } from "./pages/SessionsPage";
import { WorkspacePage } from "./pages/WorkspacePage";
import { SettingsPage } from "./pages/SettingsPage";

// The server sets <base href> to the proxy prefix ("/pi-jobs/" behind Caddy, "/" directly).
// Keep the trailing slash. The proxy redirects a bare /pi-jobs to /pi-jobs/
// and can otherwise drop a question or assignment query on reload.
const basename = new URL(document.baseURI).pathname;

export const router = createBrowserRouter([
  {
    element: (
      <AuthGate>
        <Layout />
      </AuthGate>
    ),
    children: [
      { path: "/", element: <ManagerPage /> },
      { path: "/channels/:profileKey", element: <ManagerPage /> },
      { path: "/outcomes", element: <WorkspacePage outcomes /> },
      { path: "/factory", element: <WorkspacePage /> },
      { path: "/inbox", element: <InboxPage /> },
      { path: "/work", element: <WorkPage /> },
      { path: "/team", element: <TeamPage /> },
      { path: "/projects", element: <ProjectsPage /> },
      { path: "/sessions", element: <SessionsPage /> },
      { path: "/chats", element: <ChatsPage /> },
      { path: "/chats/:id", element: <ChatPage /> },
      { path: "/jobs", element: <JobsPage /> },
      { path: "/jobs/new", element: <JobPage /> },
      { path: "/jobs/:id", element: <JobPage /> },
      { path: "/runs", element: <RunsPage /> },
      { path: "/runs/:id", element: <ItemPage /> },
      { path: "/settings", element: <SettingsPage /> },
      { path: "*", element: <NotFound /> },
    ],
  },
], { basename });
