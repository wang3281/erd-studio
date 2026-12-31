import { startPostgres } from "../lib/judges";
import { guardRoundTrip } from "./roundtrip";

guardRoundTrip("postgresql", startPostgres);
