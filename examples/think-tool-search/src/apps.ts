/** The apps a user can connect, and what decides which tools they reach. */
export const APPS = {
  github: "GitHub",
  linear: "Linear",
  slack: "Slack",
  calendar: "Google Calendar",
  stripe: "Stripe",
  notion: "Notion"
} as const;

export type AppId = keyof typeof APPS;

export type Role = "member" | "admin";

/** What decides the catalog: the apps the user connected, and their role. */
export type Workspace = {
  connected: AppId[];
  role: Role;
};
