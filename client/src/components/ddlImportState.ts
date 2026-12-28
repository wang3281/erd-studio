import type { parseDDL } from "../core/parser/index";

type DDLPreview = ReturnType<typeof parseDDL>;

const CARD_LINES = 8;
const CARD_LENGTH = 2_000;
const MEGABYTE = 1024 * 1024;

export function canApplyDDLImport(isEditor: boolean, preview: DDLPreview | null): boolean {
  return Boolean(
    isEditor &&
    preview &&
    preview.errors.length === 0 &&
    (preview.schema.entities.length > 0 || preview.alters.length > 0),
  );
}

/** A text field turns every kind of line break into \n. */
export function normalizeLineBreaks(text: string): string {
  return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
}

export function summarizeDDL(ddl: string): { size: string; lineCount: number; firstLines: string } {
  let lineCount = ddl.endsWith("\n") ? 0 : 1;
  for (let i = ddl.indexOf("\n"); i >= 0; i = ddl.indexOf("\n", i + 1)) lineCount++;
  const bytes = new Blob([ddl]).size;
  return {
    size: bytes < MEGABYTE ? `${Math.round(bytes / 1024)} KB` : `${(bytes / MEGABYTE).toFixed(1)} MB`,
    lineCount,
    firstLines: ddl.slice(0, CARD_LENGTH).split("\n", CARD_LINES).join("\n"),
  };
}
