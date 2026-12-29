import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { setIdSeparator } from "../../client/src/core/model/factory";
import { ErdApi } from "./api";
import { readConfig } from "./config";
import { createMcpServer } from "./tools";

// Standard output belongs to the protocol. Messages for people go to standard error.
try {
  const config = readConfig(process.env);
  // Browsers count their ids in the same way, and both must not give out the same one.
  setIdSeparator(`m${process.pid}-`);
  const api = new ErdApi(config);
  serveStdio(() => createMcpServer(api, config.appUrl));
  console.error(`ERD Studio MCP server for ${config.appUrl.origin}${config.password ? "" : ", read only without EDIT_PASSWORD"}`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
}
