export interface Config {
  /** Where the app is opened, which is also where its API answers. */
  appUrl: URL;
  password: string | undefined;
}

/** Reads the names that server/.env uses, so that one file is enough for both. */
export function readConfig(env: NodeJS.ProcessEnv): Config {
  const address = env.APP_BASE_URL?.trim() || "http://localhost:5173";
  const appUrl = URL.canParse(address) ? new URL(address) : null;
  if (!appUrl || !/^https?:$/.test(appUrl.protocol) || appUrl.username || appUrl.password) {
    throw new Error("APP_BASE_URL must be the address where ERD Studio is opened, such as http://localhost:5173");
  }
  const password = env.EDIT_PASSWORD;
  // The second one is what .env.example has in place of a password.
  const hasPassword = !["", "[SET_LOCALLY]"].includes(password?.trim() ?? "");
  return { appUrl, password: hasPassword ? password : undefined };
}
