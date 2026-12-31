import { describe } from "vitest";
import { startMySQL } from "../lib/judges";
import { guardRoundTrip } from "./roundtrip";

const url = process.env.GUARDS_MYSQL_URL;

// Without a server there is nobody to ask. Only a developer may go without.
if (!url && process.env.CI) throw new Error("GUARDS_MYSQL_URL does not name a MySQL server.");
describe.skipIf(!url)("with a MySQL server", () => guardRoundTrip("mysql", () => startMySQL(url!)));
