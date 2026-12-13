import type { HistoryState } from "./history";
import type { PrintOptions } from "./print/imposition";
import type { DocExceptions } from "./print/orientation";
import type { RecentDoc } from "./recent";

export type ThemeSetting = "auto" | "light" | "dark";

/** An external application offered in the "Open with" menu. */
export interface OpenWithApp {
  name: string;
  /** Executable (path or name on PATH); on macOS an application name for `open -a` also works. */
  program: string;
  /** Arguments; "{file}" is replaced by the document path, which is appended when absent. */
  args?: string[];
  /** Extensions (without dot) the entry applies to; all documents when absent. */
  extensions?: string[];
}

/** User preferences, stored as `config.json` in the app config directory. */
/** Default and limits of the double Tab gap in ms. */
export const DOUBLE_TAB_MS = 300;
export const DOUBLE_TAB_RANGE = [120, 800] as const;

/** The double Tab gap of the settings, within its limits. */
export function doubleTabMs(config: Pick<Config, "doubleTabMs">): number {
  const ms = Number(config.doubleTabMs);
  if (!Number.isFinite(ms)) return DOUBLE_TAB_MS;
  return Math.min(DOUBLE_TAB_RANGE[1], Math.max(DOUBLE_TAB_RANGE[0], Math.round(ms)));
}

export interface Config {
  theme: ThemeSetting;
  /** Markdown extension plugin id -> enabled. Missing ids fall back to the plugin default. */
  plugins: Record<string, boolean>;
  /** Document format id -> enabled. */
  formats: Record<string, boolean>;
  openWith: OpenWithApp[];
  /** Tables, code, diagrams and images wider than the text column may use the width of the window (default on). */
  wideObjects?: boolean;
  /** Width ruler above Markdown documents (default on). */
  ruler?: boolean;
  /** Orientation marks next to the continuous text of Markdown documents (default on). */
  orientationMarks?: boolean;
  /** Your page orientation exceptions per document (full path), see print/orientation.ts. */
  pageExceptions?: Record<string, DocExceptions>;
  /** Text column and widest object in CSS px at 100 % zoom (set with the ruler). */
  widths?: { text: number; objects: number };
  /** Last used print settings. */
  print?: PrintOptions;
  /** Zoom a newly opened document starts with, continuous view and page view (1 = 100 %). */
  zoomContinuous?: number;
  zoomPages?: number;
  /** Side of the table of contents (default left), how much detail it shows (0 or missing = everything, see detailSteps in ui/toc.ts), and its width in px. */
  tocSide?: "left" | "right";
  tocDetail?: number;
  tocWidth?: number;
  /** Web links in documents: "ask" (default) offers the browsers on each click, "default" opens the default browser right away, anything else is the program of the browser to open right away. */
  webLinks?: string;
  /** Longest gap between two Tab presses that still counts as a double Tab, in ms (default DOUBLE_TAB_MS). */
  doubleTabMs?: number;
  /** Check for a new version once a day at start. */
  checkUpdates: boolean;
  /** Time of the last update check (ms since epoch). */
  lastUpdateCheck?: number;
  /** Version the user chose to skip. */
  skippedVersion?: string;
  /** Last version whose release notes were shown ("What's new" after an install or update). */
  seenVersion?: string;
  /** The plugins chosen in the installer were installed for this user (once; later Settings decide). */
  installerPluginsDone?: boolean;
  /** Plugin index to use instead of the one of this release (testing plugins before a release). */
  pluginIndex?: string;
}

/** Open tabs etc., stored as `session.json`; restored on the next start. */
export interface Session {
  tabs: HistoryState[];
  active: number;
  zoom: number;
  toc: boolean;
  /** Recently closed tabs for Ctrl+Shift+T, newest last. */
  closed: HistoryState[];
  /** Recently opened documents, newest first. */
  recent: RecentDoc[];
  /** Indexes of the tabs shown side by side, left to right (one entry = a single document). */
  panes: number[];
  /** Relative widths of the panes. */
  paneSizes: number[];
  /** Indexes of the tabs shown as printed pages instead of continuous text. */
  pageTabs: number[];
  /** Sheets per row in page view; 0 = as many as fit. */
  pageColumns: number;
  /** Zoom of each tab (same order as `tabs`), continuous view; new documents start at the preset. */
  zooms?: number[];
  /** The same for the page view. */
  pageZooms?: number[];
}

export const DEFAULT_CONFIG: Config = { theme: "auto", plugins: {}, formats: {}, openWith: [], checkUpdates: true };

export const DEFAULT_SESSION: Session = { tabs: [], active: 0, zoom: 1, toc: false, closed: [], recent: [], panes: [], paneSizes: [], pageTabs: [], pageColumns: 0 };
