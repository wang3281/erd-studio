import type { EntityStatus } from "../core/model/types";

export const HEADER_HEIGHT = 40;
export const HEADER_HEIGHT_WITH_COMMENT = 52;
export const ROW_HEIGHT = 28;
export const DEFAULT_WIDTH = 220;
export const ENTITY_PADDING = 12;
export const GRID_SIZE = 20;
/** "+N columns" line under a card that leaves columns out. */
export const FOOTER_HEIGHT = 24;
export const OVERVIEW_CARD_HEIGHT = 120;

export function getHeaderHeight(hasComment: boolean): number {
  return hasComment ? HEADER_HEIGHT_WITH_COMMENT : HEADER_HEIGHT;
}

export type Theme = "light" | "dark";

export interface ColorScheme {
  bg: string;
  gridDot: string;
  entityBg: string;
  entityHeader: string;
  entityHeaderText: string;
  entityHeaderComment: string;
  headerCommentBadgeBg: string;
  entityBorder: string;
  entityBorderSelected: string;
  entityShadow: string;
  columnText: string;
  columnComment: string;
  columnSeparator: string;
  columnType: string;
  nnBadge: string;
  uqBadge: string;
  pkIcon: string;
  fkIcon: string;
  relationLine: string;
  relationLineInferred: string;
  relationLineInferredSelected: string;
  relationLineAI: string;
  relationLineAISelected: string;
  relationPinBg: string;
  relationPinBorder: string;
  relationPinText: string;
  fkHighlight: string;
  /** Glow border of the focused table, and lines connected to it. */
  focus: string;
  focusGlow: string;
  /** Moving dashes drawn over an active line. */
  flowDash: string;
  /** Idle lines are drawn at IDLE_EDGE_ALPHA, so they start from a stronger color. */
  relationLineIdle: string;
  pkBadgeBg: string;
  fkBadgeBg: string;
  entityStatus: Record<EntityStatus, { bg: string; fg: string; label: string }>;
}

export const RELATION_ENDPOINT_RADIUS = 3.5;
export const ARROW_HEAD_SIZE = 11;
export const CROW_FOOT_SIZE = 12;
export const CROW_FOOT_STROKE = 2;
export const RELATION_PIN_PADDING_X = 6;
export const RELATION_PIN_PADDING_Y = 3;
export const RELATION_PIN_OFFSET = 10;
export const RELATION_PIN_RADIUS = 6;

/** Nothing selected: lines sit in the background. */
export const IDLE_EDGE_ALPHA = 0.15;
/** Lines inside a filtered domain. */
export const DOMAIN_EDGE_ALPHA = 0.4;
/** Tables and lines outside the current focus. */
export const DIMMED_ENTITY_ALPHA = 0.22;
export const DIMMED_EDGE_ALPHA = 0.06;

const LIGHT_COLORS: ColorScheme = {
  bg: "#F8FAFC",
  gridDot: "#CBD5E1",
  entityBg: "#FFFFFF",
  entityHeader: "#F1F5F9",
  entityHeaderText: "#0F172A",
  entityHeaderComment: "#475569",
  headerCommentBadgeBg: "rgba(0, 0, 0, 0)",
  entityBorder: "#E2E8F0",
  entityBorderSelected: "#2563EB",
  entityShadow: "rgba(15, 23, 42, 0.10)",
  columnText: "#0F172A",
  columnComment: "#475569",
  columnSeparator: "#94A3B8",
  columnType: "#64748B",
  nnBadge: "#DC2626",
  uqBadge: "#7C3AED",
  pkIcon: "#B45309",
  fkIcon: "#047857",
  relationLine: "#94A3B8",
  relationLineInferred: "#D97706",
  relationLineInferredSelected: "#B45309",
  relationLineAI: "#7C3AED",
  relationLineAISelected: "#6D28D9",
  relationPinBg: "#FFFFFF",
  relationPinBorder: "#E2E8F0",
  relationPinText: "#0F172A",
  fkHighlight: "rgba(37, 99, 235, 0.08)",
  focus: "#0891B2",
  focusGlow: "rgba(8, 145, 178, 0.55)",
  flowDash: "#CFFAFE",
  relationLineIdle: "#0F172A",
  pkBadgeBg: "rgba(217, 119, 6, 0.14)",
  fkBadgeBg: "rgba(4, 120, 87, 0.12)",
  entityStatus: {
    new: { bg: "#10B981", fg: "#FFFFFF", label: "신규" },
    existing: { bg: "#3B82F6", fg: "#FFFFFF", label: "기존" },
    modified: { bg: "#F59E0B", fg: "#0F172A", label: "변경" },
    deprecated: { bg: "#6B7280", fg: "#FFFFFF", label: "삭제예정" },
  },
};

const DARK_COLORS: ColorScheme = {
  bg: "#0D1117",
  gridDot: "#21262D",
  entityBg: "#161B22",
  entityHeader: "#1F2630",
  entityHeaderText: "#F0F6FC",
  entityHeaderComment: "#A9B4C0",
  headerCommentBadgeBg: "rgba(0, 0, 0, 0)",
  entityBorder: "#30363D",
  entityBorderSelected: "#00E5FF",
  entityShadow: "rgba(1, 4, 9, 0.55)",
  columnText: "#E6EDF3",
  columnComment: "#8B949E",
  columnSeparator: "#6E7681",
  columnType: "#8B949E",
  nnBadge: "#FF7B72",
  uqBadge: "#D2A8FF",
  pkIcon: "#F59E0B",
  fkIcon: "#10B981",
  relationLine: "#6E7681",
  relationLineInferred: "#F59E0B",
  relationLineInferredSelected: "#FBBF24",
  relationLineAI: "#A78BFA",
  relationLineAISelected: "#C4B5FD",
  relationPinBg: "#161B22",
  relationPinBorder: "#30363D",
  relationPinText: "#E6EDF3",
  fkHighlight: "rgba(56, 189, 248, 0.07)",
  focus: "#00E5FF",
  focusGlow: "rgba(0, 229, 255, 0.75)",
  flowDash: "#E0FCFF",
  relationLineIdle: "#C9D1D9",
  pkBadgeBg: "rgba(245, 158, 11, 0.16)",
  fkBadgeBg: "rgba(16, 185, 129, 0.16)",
  entityStatus: {
    new: { bg: "#10B981", fg: "#0D1117", label: "신규" },
    existing: { bg: "#38BDF8", fg: "#0D1117", label: "기존" },
    modified: { bg: "#FBBF24", fg: "#0D1117", label: "변경" },
    deprecated: { bg: "#8B949E", fg: "#0D1117", label: "삭제예정" },
  },
};

export const COLORS = LIGHT_COLORS;

export function getColors(theme: Theme): ColorScheme {
  return theme === "dark" ? DARK_COLORS : LIGHT_COLORS;
}

const SANS_STACK = "'Pretendard Variable', Pretendard, Inter, system-ui, sans-serif";
const MONO_STACK = "'JetBrains Mono Variable', 'JetBrains Mono', 'Fira Code', ui-monospace, monospace";

/** Physical names, columns and types are monospaced; logical names and UI text are not. */
export const FONTS = {
  header: `600 14px ${MONO_STACK}`,
  headerComment: `500 12px ${SANS_STACK}`,
  column: `400 13px ${MONO_STACK}`,
  columnComment: `500 11px ${SANS_STACK}`,
  columnType: `400 12px ${MONO_STACK}`,
  nnBadge: `600 10px ${MONO_STACK}`,
  icon: `400 12px ${SANS_STACK}`,
  domainLabel: `600 20px ${SANS_STACK}`,
} as const;
