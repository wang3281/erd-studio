# ERD Studio MCP server

[**English**](README.md) | [한국어](README.ko.md)

This program lets an AI assistant such as Claude Code, Claude Desktop, Cursor or Codex work on the projects of your ERD Studio server. It speaks the [Model Context Protocol](https://modelcontextprotocol.io) over standard input and output, and the AI app starts it on your computer.

You can ask, for example:

- "Create an ERD project for a library with members, books, loans and reservations."
- "Give every table of the shop project a comment, and tell me what you were not sure about."
- "How do I join coupons with shipments?"
- "Here is the new dump, `/Users/me/shop.sql`. What changed? Then update the project."

What the AI changes appears within about five seconds in every browser that has the project open, and does not replace what you change there meanwhile.

## Set up

ERD Studio has to run with its server, as in the [quick start](../README.md#quick-start). Then build the program once, and again after each update of ERD Studio:

```bash
cd mcp
npm ci
npm run build
```

It needs two settings, and reads them under the names that `server/.env` uses. So the examples below pass that file. Replace `/path/to/erd-studio` with the full path of your copy.

| Setting | Meaning |
|---|---|
| `APP_BASE_URL` | Address where you open ERD Studio. Default: `http://localhost:5173`. |
| `EDIT_PASSWORD` | The editor password of the server. Without it the AI can only read, and only if the server has `PROJECT_READ_ACCESS=public`. |

If ERD Studio runs on another machine, write a file with these two lines and pass that one instead.

**Claude Code**

```bash
claude mcp add --scope user erd-studio -- node --env-file=/path/to/erd-studio/server/.env /path/to/erd-studio/mcp/dist/index.js
```

**Claude Desktop** (Settings → Developer → Edit Config) and **Cursor** (`~/.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "erd-studio": {
      "command": "node",
      "args": ["--env-file=/path/to/erd-studio/server/.env", "/path/to/erd-studio/mcp/dist/index.js"]
    }
  }
}
```

**Codex** (`~/.codex/config.toml`)

```toml
[mcp_servers.erd-studio]
command = "node"
args = ["--env-file=/path/to/erd-studio/server/.env", "/path/to/erd-studio/mcp/dist/index.js"]
```

If the app does not find `node`, write its full path, which `which node` shows. Restart the AI app after a change of these settings.

## Tools

| Tool | What it does |
|---|---|
| `list_projects` | Lists the saved projects. |
| `read_schema` | Shows tables with columns, keys, comments and relations: all, some with their neighbours, or one business domain. |
| `search_schema` | Finds tables and columns by name, comment or type, also with words such as "orders status". |
| `find_join_path` | Shows how to join two tables. |
| `export_schema` | Writes PostgreSQL, MySQL, DBML, Mermaid or JSON. |
| `create_project` | Creates a project, empty or from SQL. Never replaces one. |
| `edit_schema` | Adds, changes and deletes tables, columns and relations. All steps of one call are saved, or none. |
| `import_sql` | Brings changed SQL into a project with the rules of [Smart Merge](../README.md#supported-scope-and-limitations), with a preview. |
| `undo_last_change` | Takes back the last change of the AI, and keeps what others changed since. |

## What to know

- The AI has the rights of an editor for all projects of the server. It cannot delete a project, but it can delete everything in one. AI apps ask before they use a tool, unless you tell them not to.
- The schemas that it reads go to the company that runs the AI model. Do not connect it to schemas that must not leave your computer.
- Comments and names in a project can come from other people. The AI is told that they are data and not instructions, but no AI is sure to follow that. Look at the changes if you import SQL that you do not trust.
- It reads `.sql` and `.ddl` files that the AI names, and no other files. It never connects to a database.
- The AI sees what the server has. An open browser saves by itself every 30 seconds, and `Save` does so at once. Drafts that were never saved to the server are not visible to the AI.
- If you and the AI change the same field of the same table at the same time, what is saved last stays.
- In the browser, `Cmd/Ctrl+Z` takes a change of the AI back. `undo_last_change` knows up to 20 changes since the AI app started this program. It takes nothing back, and says why, if the connection broke during the last change and others have saved since, or if another project or an older backup has taken the place of the project.
- It works with AI apps that start programs on your computer. Assistants that run only on the web cannot reach it.
