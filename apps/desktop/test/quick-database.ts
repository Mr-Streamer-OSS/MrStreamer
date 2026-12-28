// Importing this has the databases the app opens in a test leave their writes to the system instead
// of waiting for the disk to have them, and give up on another connection's lock after 20 ms
// instead of a second. SQLite works on the app's own thread, so either wait stops everything else
// in the test with it, its deadlines excepted. What a write leaves for other connections and later
// starts to read is the same: only a power cut could tell.
import { DatabaseSync } from "node:sqlite";

const exec = DatabaseSync.prototype.exec;

DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string) {
  // How the app sets up a database it opens (src/main/platform/database.ts). Its switch to
  // write-ahead logging writes too, so the wait is off before it.
  const opening = sql.includes("synchronous = normal");

  if (opening) exec.call(this, "pragma synchronous = off; pragma busy_timeout = 20;");

  exec.call(this, opening ? sql.replace("synchronous = normal", "synchronous = off") : sql);
};
