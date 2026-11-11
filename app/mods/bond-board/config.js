// Where the bond-app orchestrator listens and where its D13 token file is. `npm run
// app:install` rewrites this file in the installed copy; the token itself is never
// written here: the mods read it from its 0600 file when they need it.
export const CONFIG = {
  api: "http://127.0.0.1:3000/api/v1",
  // null: ~/.bond-app/token (the orchestrator's default data dir)
  tokenFile: null,
};
