import { parseDDL } from "./index";
import type { ParseResult } from "../model/types";

/** Nobody reads more than that, and a dump can have a warning for each of its rows. */
const MAX_LISTED_PROBLEMS = 100;

/** A parse result with the first errors and warnings only, and the number of all of them. */
export interface DDLPreview extends ParseResult {
  errorCount: number;
  warningCount: number;
}

export function previewDDL(ddl: string): DDLPreview {
  const result = parseDDL(ddl);
  return {
    ...result,
    errors: result.errors.slice(0, MAX_LISTED_PROBLEMS),
    warnings: result.warnings.slice(0, MAX_LISTED_PROBLEMS),
    errorCount: result.errors.length,
    warningCount: result.warnings.length,
  };
}
