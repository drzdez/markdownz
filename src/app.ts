import * as backend from "./backend";
import { ErrorView } from "./formats/errorView";
import { FORMATS, fileFilters, formatFor } from "./formats/registry";
import type { DocumentView, FormatPlugin, ViewContext } from "./formats/types";
import { HistoryTree, type HistoryState } from "./history";
import { markMissing, relativeTime, touchRecent, type RecentDoc } from "./recent";
import { shouldCheck, shouldOffer } from "./update";
import { showUpdateDialog } from "./ui/updateDialog";
import { classifyLink } from "./links";
import { basename, dirname, extname, samePath } from "./paths";
import { DEFAULT_CONFIG, DEFAULT_SESSION, doubleTabMs, type Config, type Session } from "./state";
import { dropIndex, indicesToClose, moveItem, type CloseScope } from "./tabops";
import { showContextMenu, visibleKeys, type MenuItem } from "./ui/contextMenu";
import { folderIcon } from "./ui/icons";
import { DEFAULT_PRINT_OPTIONS, type Orientation, type PrintOptions } from "./print/imposition";
import { cropText, pruneExceptions, sameAnchor, withItems, type BlockAnchor, type Crop, type DocExceptions, type LocalException } from "./print/orientation";
import { addToProjectFile, EMPTY_PROJECT, PROJECT_EXTENSION, serializeProject, setProjectFormats } from "./formats/project";
import { ViewStore } from "./viewStore";
import { insertLine, isMarkerLine, moveLine, onlyMarkersChanged, removeLine, replaceLine } from "./print/markerEdit";
import { setGhost, type MarkAction } from "./ui/orientationMarks";
import type { OrientationTarget } from "./formats/types";
import { columnsChoice, parseRangeText, rangeText, type SheetChoice, type SheetState } from "./formats/sheets";
import { APP_VERSION, RELEASES, releasesSince } from "./releaseNotes";
import * as plugins from "./plugins/manager";
import type { PluginManifest } from "./plugins/api";
import { pickForward, showHelp, showHistoryTree, showSettings, showWhatsNew, type HelpSection } from "./ui/dialogs";
import { PageView, pageViewKey, type PageColumns } from "./ui/pageView";
import { openPrintDialog } from "./ui/printDialog";
import { Finder } from "./ui/find";
import { el, openModal, topLayer } from "./ui/overlay";
import { effectiveTheme, initTheme, setTheme } from "./ui/theme";
import { TOC_WIDTH, Toc } from "./ui/toc";

const ZOOM_MIN = 0.3;
const ZOOM_MAX = 4;
const MAX_CLOSED = 20;
/** Documents shown side by side at most. */
const MAX_PANES = 6;
/** Narrowest pane while resizing, px. */
const MIN_PANE = 160;

/** How to position the view after rendering. */
type ScrollMode = "restore" | "keep" | "top" | { hash: string };

class Tab {
  /** Holds the tab's document view; each tab keeps its own so switching tabs is instant. */
  readonly frame = el("div", { className: "doc-frame" });
  view: DocumentView | null = null;
  /** Format of `view`, null for error views. */
  format: FormatPlugin | null = null;
  /** History node currently shown, -1 when nothing is rendered yet. */
  renderedNode = -1;
  stale = true;
  /** Increments per render; late results of superseded renders are dropped. */
  token = 0;
  /** Zoom the view was last rendered with. */
  zoom = 0;
  /** Zoom of this document in the continuous view and in the page view; new documents start at the presets. */
  flowScale = 1;
  pageScale = 1;
  /** Title bar of the pane, visible when documents are shown side by side. */
  readonly head = el("div", { className: "pane-head" });
  readonly headTitle = el("span", { className: "pane-title" });
  /** The document laid out as printed pages; created on first use of the page view. */
  pages: PageView | null = null;
  /** Shows printed pages instead of the continuous document. */
  pageMode = false;
  /** Relative width when shown side by side. */
  size = 1;
  /** Increments whenever the document is (re)loaded, so the page view knows when to rebuild. */
  version = 0;

  constructor(public history: HistoryTree) {
    this.frame.hidden = true;
    this.head.append(this.headTitle);
    this.frame.append(this.head);
  }

  get path(): string {
    return this.history.current.path;
  }

  get title(): string {
    return this.history.current.title || basename(this.path);
  }

  setView(view: DocumentView, format: FormatPlugin | null): void {
    this.view?.dispose();
    this.view = view;
    this.format = format;
    this.frame.replaceChildren(this.head, view.element, ...(this.pages ? [this.pages.element] : []));
    this.showMode();
  }

  /** Zoom of the view shown now. */
  get scale(): number {
    return this.pageMode ? this.pageScale : this.flowScale;
  }

  set scale(value: number) {
    if (this.pageMode) this.pageScale = value;
    else this.flowScale = value;
  }

  /** True when the page view is shown (it needs a document that can be laid out as pages). */
  get paged(): boolean {
    return this.pageMode && !!this.pages && !!this.view?.printPages;
  }

  /** The element that scrolls and takes keyboard focus. */
  get scroller(): HTMLElement | null {
    return this.paged ? this.pages!.element : (this.view?.element ?? null);
  }

  /** Shows either the continuous document or its pages. */
  showMode(): void {
    const paged = this.paged;
    if (this.view) this.view.element.hidden = paged;
    if (this.pages) this.pages.element.hidden = !paged;
  }

  /** Remembers the reading position of the current history node (of the continuous view). */
  saveScroll(): void {
    if (this.view && !this.paged && this.renderedNode === this.history.current.id) this.history.current.scroll = this.view.element.scrollTop;
  }

  dispose(): void {
    this.view?.dispose();
    this.pages?.dispose();
    this.frame.remove();
  }
}

export class App {
  private tabs: Tab[] = [];
  /** Tabs shown side by side, left to right; the active tab is always one of them. */
  private panes: Tab[] = [];
  private active: Tab | null = null;
  private config: Config = DEFAULT_CONFIG;
  private session: Session = DEFAULT_SESSION;
  private docs = document.getElementById("docs")!;
  private tabbar = document.getElementById("tabbar")!;
  private toc = new Toc();
  private finder = new Finder(
    () => (this.active?.paged ? "Find works in the continuous view (Ctrl+Shift+P)" : (this.active?.view?.find ?? null)),
    () => this.active?.scroller?.focus({ preventScroll: true }),
  );
  private pagesTimer?: number;
  /** Marker edits that Ctrl+Z can undo, newest last. */
  private markUndo: { path: string; before: string; after: string }[] = [];
  private welcome: HTMLElement | null = null;
  private saveTimer?: number;
  private watched = "";
  private changeTimers = new Map<string, number>();
  /** Your view settings of documents, one file per document (see viewStore.ts). */
  private viewStore = new ViewStore();
  /** Tabs chosen with Ctrl+click (e.g. to make a print project of them). */
  private selected = new Set<Tab>();

  async start(): Promise<void> {
    const saved = await backend.loadState<Partial<Config>>("config");
    this.config = { ...DEFAULT_CONFIG, ...saved };
    // Your view settings live in their own files; versions up to 0.4.14 kept them in the config.
    const stored = await this.viewStore.load();
    this.config.pageExceptions = pruneExceptions({ ...saved?.pageExceptions, ...stored }, Date.now());
    if (saved?.pageExceptions && (await this.viewStore.sync(this.config.pageExceptions))) await this.persistConfig();
    setProjectFormats((path) => formatFor(path, this.config));
    this.session = { ...DEFAULT_SESSION, ...(await backend.loadState<Session>("session")) };
    initTheme(this.config.theme, () => this.rerenderAll());
    await plugins.loadInstalled().catch((e) => console.warn("cannot list the installed plugins", e));
    for (const format of FORMATS) format.configure?.(this.config);
    this.toc.visible = this.session.toc;
    this.toc.options = { side: this.config.tocSide ?? "left", detail: this.config.tocDetail ?? 0, width: this.config.tocWidth ?? TOC_WIDTH };
    this.toc.place();
    this.toc.onOptionsChange = (o) => void this.updateConfig({ ...this.config, tocSide: o.side, tocDetail: o.detail, tocWidth: o.width });
    this.toc.onToggle = () => this.toggleToc();
    this.bindEvents();

    for (const state of this.session.tabs) {
      try {
        this.addTab(HistoryTree.fromJSON(state));
      } catch (e) {
        console.warn("skipping broken tab state", e);
      }
    }
    const restored = this.tabs[Math.min(Math.max(this.session.active, 0), this.tabs.length - 1)];
    for (const i of this.session.pageTabs) if (this.tabs[i]) this.tabs[i].pageMode = true;
    // Restored tabs keep their zoom; anything opened anew starts at 100 %.
    this.session.zooms?.forEach((z, i) => this.tabs[i] && (this.tabs[i].flowScale = this.clampZoom(z)));
    this.session.pageZooms?.forEach((z, i) => this.tabs[i] && (this.tabs[i].pageScale = this.clampZoom(z)));
    this.session.panes.forEach((i, n) => {
      const tab = this.tabs[i];
      if (!tab || this.panes.includes(tab) || this.panes.length >= MAX_PANES) return;
      tab.size = this.session.paneSizes[n] > 0 ? this.session.paneSizes[n] : 1;
      this.panes.push(tab);
    });
    if (restored && !this.panes.includes(restored)) this.panes = [restored];
    this.active = restored ?? null;
    const startup = await backend.takeStartupFiles();
    if (startup.length) await this.openFiles(startup);
    else if (restored) await this.activate(restored);
    else this.showWelcome();
    await backend.showWindow();
    // Plugins installed with another version are replaced by those of this one.
    void plugins
      .updateInstalled(this.config)
      .then((changed) => changed && this.pluginsChanged())
      .catch(() => {});
    const chosen = this.config.installerPluginsDone ? [] : await backend.installerPlugins().catch(() => []);
    void this.installChosenPlugins(chosen);
    if (!this.showNewReleases(!chosen.length) && this.config.checkUpdates && shouldCheck(this.config.lastUpdateCheck, Date.now())) void this.checkUpdates(false);
  }

  private help(section?: HelpSection): void {
    showHelp((url) => void this.openWebLink(url), section);
  }

  /**
   * Once per user, the plugins chosen in the installer (Windows MSI) are downloaded;
   * offline, the next start tries again. Afterwards only Settings → Plugins decides.
   */
  private async installChosenPlugins(ids: string[]): Promise<void> {
    if (this.config.installerPluginsDone || !backend.inTauri) return;
    try {
      const names = ids.length ? await plugins.installChosen(this.config, ids) : [];
      this.config = { ...this.config, installerPluginsDone: true };
      void this.persistConfig();
      if (names.length) {
        this.pluginsChanged();
        toast(`Installed the plugins chosen in the installer: ${names.join(", ")}. Settings → Plugins adds or removes plugins.`);
      }
    } catch {
      toast("Cannot download the plugins chosen in the installer now; Markdownz tries again at the next start.");
    }
  }

  /** Release notes once after an install or an update (with a word about plugins for new users); true when shown. */
  private showNewReleases(offerPlugins: boolean): boolean {
    if (!backend.inTauri || this.config.seenVersion === APP_VERSION) return false;
    const releases = releasesSince(RELEASES, this.config.seenVersion, APP_VERSION);
    const firstSeen = this.config.seenVersion;
    this.config = { ...this.config, seenVersion: APP_VERSION };
    void this.persistConfig();
    if (!releases.length) return false;
    // Installed anew or from a version without plugins: say that they exist.
    const newUser = offerPlugins && firstSeen === undefined;
    showWhatsNew(releases, () => this.help("about"), newUser ? () => this.openSettings("plugins") : undefined);
    return true;
  }

  /**
   * Looks for a new version. Automatic checks (at start, at most once a day)
   * stay silent when there is nothing to offer or the network fails; a manual
   * check reports the result and ignores a skipped version.
   */
  async checkUpdates(manual: boolean): Promise<void> {
    this.config = { ...this.config, lastUpdateCheck: Date.now() };
    void this.persistConfig();
    let update: backend.AvailableUpdate | null;
    try {
      update = await backend.checkForUpdate();
    } catch (e) {
      if (manual) toast(`Cannot check for updates: ${e}`);
      return;
    }
    if (!update || !shouldOffer(update.current, update.version, manual ? undefined : this.config.skippedVersion)) {
      if (manual) toast(update ? `Markdownz ${update.current} is up to date.` : "Markdownz is up to date.");
      return;
    }
    const available = update;
    showUpdateDialog({
      ...available,
      install: (onProgress) => available.install(onProgress),
      openDownloadPage: () => backend.openExternal(`https://github.com/drzdez/markdownz/releases/tag/v${available.version}`),
      skip: () => {
        this.config = { ...this.config, skippedVersion: available.version };
        void this.persistConfig();
      },
    });
  }

  private viewContext(tab: Tab): ViewContext {
    return { theme: effectiveTheme(), zoom: tab.flowScale };
  }

  private isViewable = (path: string) => formatFor(path, this.config) !== null;

  // ---------------------------------------------------------------- tabs

  async openFiles(paths: string[]): Promise<void> {
    let last: Tab | null = null;
    for (const path of paths) last = await this.openFile(path);
    if (last) await this.activate(last);
    await backend.showWindow();
  }

  /** Returns the tab showing `path`, creating it when needed (not activated). */
  private async openFile(path: string): Promise<Tab> {
    const canonical = await backend.resolvePath(path).catch(() => path);
    return this.tabs.find((t) => samePath(t.path, canonical)) ?? this.addTab(new HistoryTree(canonical));
  }

  private addTab(history: HistoryTree, index = this.tabs.length): Tab {
    const tab = new Tab(history);
    // A newly opened document starts at the zoom from the settings (restored tabs get theirs afterwards).
    tab.flowScale = this.clampZoom(this.config.zoomContinuous ?? 1);
    tab.pageScale = this.clampZoom(this.config.zoomPages ?? 1);
    const close = el("button", { className: "pane-close", textContent: "×", title: "Remove from side by side (the tab stays open)" });
    close.addEventListener("click", () => this.closePane(tab));
    tab.head.append(close);
    // Clicking into a pane makes it the active one (toolbar, find, table of contents follow it).
    tab.frame.addEventListener(
      "pointerdown",
      (e) => {
        if (tab !== this.active && this.panes.includes(tab) && !(e.target as Element).closest(".pane-close")) void this.activate(tab);
      },
      true,
    );
    this.docs.append(tab.frame);
    this.tabs.splice(index, 0, tab);
    this.renderTabbar();
    this.scheduleSave();
    return tab;
  }

  /** Makes `tab` the active one; a tab that is not shown replaces the document in the active pane. */
  private async activate(tab: Tab): Promise<void> {
    this.hideWelcome();
    if (!this.panes.includes(tab)) {
      const at = this.active ? this.panes.indexOf(this.active) : -1;
      if (at >= 0) {
        tab.size = this.panes[at].size;
        this.panes[at] = tab;
      } else this.panes.push(tab);
    }
    this.active = tab;
    this.layoutPanes();
    this.renderTabbar();
    // Other panes restored from the session may not be rendered yet.
    for (const t of this.panes) if (t !== tab && this.needsRender(t)) void this.renderTab(t, "restore");
    if (this.needsRender(tab)) await this.renderTab(tab, "restore");
    else {
      if (tab.zoom !== tab.flowScale) this.applyViewZoom(tab);
      if (tab.pageMode) void this.buildPages(tab);
      this.afterShow(tab);
      // Switching to an already rendered tab also counts as viewing the document.
      if (tab.format) this.session.recent = touchRecent(this.session.recent, tab.path, tab.history.current.title, Date.now());
    }
    this.touchExceptions(tab.path);
    void this.followMoved(tab);
    if (tab === this.active) tab.scroller?.focus({ preventScroll: true });
    this.scheduleSave();
  }

  private needsRender(tab: Tab): boolean {
    return tab.stale || tab.renderedNode !== tab.history.current.id;
  }

  private closeTab(tab: Tab | null): void {
    if (tab) this.closeTabs(tab, "this");
  }

  /** Closes tabs relative to `tab`; closed tabs can be reopened with Ctrl+Shift+T. */
  private closeTabs(tab: Tab, scope: CloseScope): void {
    const index = this.tabs.indexOf(tab);
    const closing = indicesToClose(this.tabs.length, index, scope).map((i) => this.tabs[i]);
    if (!closing.length) return;
    for (const t of closing) {
      t.saveScroll();
      t.dispose();
      this.session.closed.push(t.history.toJSON());
    }
    this.session.closed = this.session.closed.slice(-MAX_CLOSED);
    const activeIndex = this.active ? this.tabs.indexOf(this.active) : -1;
    const activePane = this.active ? this.panes.indexOf(this.active) : -1;
    this.tabs = this.tabs.filter((t) => !closing.includes(t));
    this.panes = this.panes.filter((t) => !closing.includes(t));

    if (this.active && closing.includes(this.active)) {
      this.active = null;
      // Prefer the tab the action was invoked on (in the closed pane's place), then a remaining pane,
      // then the neighbour of the old active tab.
      const preferred = this.tabs.includes(tab) ? tab : null;
      if (preferred && !this.panes.includes(preferred)) this.panes.splice(Math.max(0, Math.min(activePane, this.panes.length)), 0, preferred);
      const next = preferred ?? this.panes[Math.min(activePane, this.panes.length - 1)] ?? this.tabs[Math.min(activeIndex, this.tabs.length - 1)];
      if (next) void this.activate(next);
      else this.showWelcome();
    }
    this.layoutPanes();
    this.renderTabbar();
    this.updateWatch();
    this.scheduleSave();
  }

  private async showTabMenu(tab: Tab, x: number, y: number): Promise<void> {
    const apps = await this.systemApps(tab.path);
    const index = this.tabs.indexOf(tab);
    const last = this.tabs.length - 1;
    const shown = this.panes.includes(tab);
    showContextMenu(x, y, [
      shown && this.panes.length > 1
        ? { label: "Remove from side by side", action: () => this.closePane(tab) }
        : { label: "Show side by side", disabled: shown || this.panes.length >= MAX_PANES, action: () => void this.showSideBySide(tab) },
      null,
      { label: "Copy file", disabled: !backend.canCopyFile, action: () => this.copyFile(tab.path) },
      { label: "Copy document path", action: () => this.copyPath(tab.path) },
      null,
      { label: "Close", hint: "Ctrl+W", action: () => this.closeTabs(tab, "this") },
      { label: "Close others", disabled: !last, action: () => this.closeTabs(tab, "others") },
      { label: "Close tabs to the right", disabled: index === last, action: () => this.closeTabs(tab, "right") },
      { label: "Close tabs to the left", disabled: index === 0, action: () => this.closeTabs(tab, "left") },
      { label: "Close all", action: () => this.closeTabs(tab, "all") },
      null,
      { label: "Reopen closed tab", hint: "Ctrl+Shift+T", disabled: !this.session.closed.length, action: () => this.reopenClosed() },
      null,
      { label: "Print…", hint: "Ctrl+P", disabled: tab !== this.active || !tab.view?.printPages, action: () => this.print() },
      ...this.projectItems(tab, x, y),
      ...this.openWithItems(tab.path, apps, false),
    ]);
  }

  /**
   * Print project entries of the tab menu: for the tab, or for all tabs chosen
   * with Ctrl+click when it is one of them.
   */
  private projectItems(tab: Tab, x: number, y: number): MenuItem[] {
    const chosen = this.selected.has(tab) && this.selected.size > 1 ? this.tabs.filter((t) => this.selected.has(t)) : [tab];
    const paths = chosen.filter((t) => this.printable(t.path)).map((t) => t.path);
    const what = paths.length > 1 ? `${paths.length} documents` : "the document";
    const items: MenuItem[] = [
      {
        label: paths.length > 1 ? `Add ${paths.length} tabs to a print project…` : "Add to print project…",
        detail: paths.length ? `Print ${what} together with others · Ctrl+click tabs to choose several` : "Print projects and documents that cannot be printed are left out",
        disabled: !paths.length,
        action: () => this.addToProjectMenu(paths, x, y),
      },
    ];
    if (paths.length > 1) items.push({ label: `New print project from ${paths.length} tabs…`, detail: "In the order of the tabs", action: () => void this.newProject(paths) });
    return items;
  }

  /** Documents that a print project can hold. */
  private printable(path: string): boolean {
    const format = formatFor(path, this.config);
    return !!format && format.id !== "project";
  }

  /**
   * Where to add documents: an open print project (after confirming), a new
   * one, one from the recent documents or another one chosen from disk.
   */
  private addToProjectMenu(paths: string[], x: number, y: number): void {
    const open = this.tabs.filter((t) => extname(t.path) === PROJECT_EXTENSION);
    const recent = this.session.recent.filter((r) => extname(r.path) === PROJECT_EXTENSION && !r.missing && !open.some((t) => samePath(t.path, r.path)));
    const what = paths.length > 1 ? `${paths.length} documents` : basename(paths[0] ?? "");
    const items: (MenuItem | null)[] = [{ label: `Add ${what} to a print project`, disabled: true, action: () => {} }, null];
    for (const t of open) items.push({ label: t.title, detail: `open · ${t.path}`, action: () => this.confirmAddToProject(t.path, t.title, paths) });
    if (open.length) items.push(null);
    items.push({ label: "New print project…", detail: "Choose where to save it", action: () => void this.newProject(paths) });
    for (const r of recent.slice(0, 8)) {
      items.push({ label: r.title || basename(r.path), detail: `${relativeTime(r.opened, Date.now())} · ${r.path}`, action: () => void this.addToProject(r.path, paths) });
    }
    items.push({
      label: "Other print project…",
      detail: "Choose a .mdzprint file",
      action: () => void backend.pickFiles([{ name: "Markdownz print project", extensions: [PROJECT_EXTENSION] }]).then((files) => {
        if (files[0]) void this.addToProject(files[0], paths);
      }),
    });
    showContextMenu(x, y, items);
  }

  /** An open print project gets the documents only after a confirmation. */
  private confirmAddToProject(projectPath: string, title: string, paths: string[]): void {
    const add = el("button", { className: "primary", textContent: "Add" });
    const cancel = el("button", { textContent: "Cancel" });
    const layer = openModal(
      "Add to print project",
      el(
        "div",
        {},
        el("p", { textContent: `Add to the open print project “${title}”:` }),
        el("ul", {}, ...paths.map((p) => el("li", { textContent: basename(p), title: p }))),
        el("p", { className: "mdz-hint", textContent: "They are printed after its documents; the order can be changed in the project." }),
        el("div", { className: "mdz-print-buttons" }, el("span", { className: "spacer" }), cancel, add),
      ),
    );
    cancel.addEventListener("click", () => layer.close());
    add.addEventListener("click", () => {
      layer.close();
      void this.addToProject(projectPath, paths, false);
    });
    add.focus();
  }

  /** Adds documents to a print project file and shows the project (`show` false: an open one stays in the background). */
  private async addToProject(projectPath: string, paths: string[], show = true): Promise<void> {
    let added: string[];
    try {
      added = await addToProjectFile(projectPath, paths);
    } catch (e) {
      toast(`Cannot add to the print project: ${e}`, "warning");
      return;
    }
    const name = basename(projectPath).replace(/\.mdzprint$/i, "");
    const left = paths.length - added.length;
    toast(
      added.length
        ? `Added to print project “${name}”: ${added.map((p) => basename(p)).join(", ")}${left ? ` (${left} already in it)` : ""}.`
        : `Already in print project “${name}”.`,
    );
    this.selected.clear();
    const tab = this.tabs.find((t) => samePath(t.path, projectPath));
    if (tab && this.panes.includes(tab)) void this.renderTab(tab, "keep");
    else if (tab) tab.stale = true;
    if (show) await this.openFiles([projectPath]);
    else this.renderTabbar();
  }

  /** The file itself on the clipboard: paste it into a folder or an e-mail. */
  private copyFile(path: string): void {
    backend.copyFile(path).then(
      () => toast(`File copied, paste it into a folder or an e-mail: ${basename(path)}`),
      (e) => toast(`Cannot copy the file: ${e}`),
    );
  }

  private copyPath(path: string): void {
    navigator.clipboard.writeText(path).then(
      () => toast(`Copied: ${path}`),
      (e) => toast(`Cannot copy the path: ${e}`),
    );
  }

  /** Applications the system recommends for the file (Windows); none when it cannot tell. */
  private systemApps(path: string): Promise<backend.AssocApp[]> {
    return backend.openWithApps(path).catch(() => []);
  }

  /** "Open with" entries for editors and advanced tools; Markdownz itself stays a viewer. */
  private openWithItems(path: string, system: backend.AssocApp[], copy = true): MenuItem[] {
    const ext = extname(path);
    const run = (action: () => Promise<void>) => () => void action().catch((e) => toast(`Cannot open: ${e}`));
    const apps = this.config.openWith.filter((a) => !a.extensions?.length || a.extensions.includes(ext));
    return [
      ...apps.map((app) => ({ label: `Open in ${app.name}`, action: run(() => backend.openWith(path, app.program, app.args)) })),
      ...system
        .filter((app) => !apps.some((a) => a.name === app.name))
        .map((app) => ({ label: `Open in ${app.name}`, action: run(() => backend.openWithApp(path, app.id)) })),
      {
        label: "Open with…",
        hint: "Ctrl+Shift+O",
        action: run(async () => {
          if (!backend.isMac) return backend.openWith(path);
          const app = await backend.pickApplication();
          if (app) await backend.openWith(path, "open", ["-a", app, "{file}"]);
        }),
      },
      { label: "Show in folder", action: run(() => backend.revealFile(path)) },
      ...(copy
        ? [
            { label: "Copy file", disabled: !backend.canCopyFile, action: () => this.copyFile(path) },
            { label: "Copy document path", action: () => this.copyPath(path) },
          ]
        : []),
    ];
  }

  private async showOpenWithMenu(): Promise<void> {
    const tab = this.active;
    if (!tab) return;
    const apps = await this.systemApps(tab.path);
    const anchor = this.tabbar.querySelector<HTMLElement>(".open-with")?.getBoundingClientRect();
    showContextMenu(anchor ? anchor.right - 220 : 40, anchor ? anchor.bottom + 4 : 40, [
      ...this.openWithItems(tab.path, apps),
      null,
      { label: "Print…", hint: "Ctrl+P", disabled: !tab.view?.printPages, action: () => this.print() },
    ]);
  }

  /**
   * Reorders tabs by dragging. Pointer events are used instead of HTML5
   * drag and drop, which the native file-drop handling intercepts.
   */
  private startTabDrag(tab: Tab, item: HTMLElement, down: PointerEvent): void {
    const strip = item.parentElement!;
    const startX = down.clientX;
    let dragging = false;

    const move = (e: PointerEvent) => {
      if (!dragging) {
        if (Math.abs(e.clientX - startX) < 5) return;
        dragging = true;
        item.classList.add("dragging");
      }
      const others = [...strip.children].filter((c) => c !== item) as HTMLElement[];
      const centres = others.map((o) => {
        const r = o.getBoundingClientRect();
        return r.left + r.width / 2;
      });
      const target = others[dropIndex(e.clientX, centres)] ?? null;
      if (item.nextElementSibling !== target) strip.insertBefore(item, target);
      // Scroll the tab strip when dragging near its edges.
      const bounds = strip.getBoundingClientRect();
      if (e.clientX < bounds.left + 20) strip.scrollLeft -= 10;
      else if (e.clientX > bounds.right - 20) strip.scrollLeft += 10;
    };
    // Listen on the window: moving the element in the DOM would drop pointer capture.
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (!dragging) return;
      // The click that follows pointerup must not count as a tab click.
      item.addEventListener("click", (e) => e.stopImmediatePropagation(), { capture: true, once: true });
      const to = [...strip.children].indexOf(item);
      this.tabs = moveItem(this.tabs, this.tabs.indexOf(tab), to);
      this.renderTabbar();
      this.scheduleSave();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  }

  private reopenClosed(): void {
    const state = this.session.closed.pop();
    if (!state) return;
    void this.activate(this.addTab(HistoryTree.fromJSON(state)));
  }

  private cycle(dir: number): void {
    if (!this.tabs.length || !this.active) return;
    const i = this.tabs.indexOf(this.active);
    void this.activate(this.tabs[(i + dir + this.tabs.length) % this.tabs.length]);
  }

  /**
   * Checks whether the given recent documents still exist; missing ones are
   * marked, never removed. Called only after a clicked document turned out to be
   * missing, and only for the entries visible at that moment, so long histories
   * never make the lists wait for the file system.
   */
  private async checkRecent(paths: string[]): Promise<void> {
    const results = await Promise.all(paths.map((p) => backend.resolvePath(p).then(() => true, () => false)));
    this.session.recent = markMissing(this.session.recent, new Map(paths.map((p, i) => [p, results[i]])));
    if (this.welcome) this.renderRecentList();
    this.scheduleSave();
  }

  /** `visible`: paths of the entries visible in the list that was clicked. */
  private async openRecent(entry: RecentDoc, visible: string[]): Promise<void> {
    const exists = await backend.resolvePath(entry.path).then(() => true, () => false);
    if (exists) {
      await this.openFiles([entry.path]); // showing it moves it to the top and clears "deleted"
      return;
    }
    toast(`${basename(entry.path)} no longer exists.`, "warning");
    this.session.recent = this.session.recent.map((r) => (samePath(r.path, entry.path) ? { ...r, missing: true } : r));
    if (this.welcome) this.renderRecentList();
    this.scheduleSave();
    void this.checkRecent(visible.filter((p) => !samePath(p, entry.path)));
  }

  /** Shows the document in the file manager (selected), or opens its folder when the file is gone. */
  private async showInFolder(path: string): Promise<void> {
    const exists = await backend.resolvePath(path).then(() => true, () => false);
    try {
      if (exists) await backend.revealFile(path);
      else await backend.openFolder(dirname(path));
    } catch {
      toast(`The folder of ${basename(path)} no longer exists.`, "warning");
    }
  }

  /** The "+" button: recent documents first, then the file dialog. */
  private showOpenMenu(): void {
    const anchor = this.tabbar.querySelector<HTMLElement>(".open-button")?.getBoundingClientRect();
    const recent: MenuItem[] = this.session.recent.map((r) => ({
      label: r.title || basename(r.path),
      detail: r.missing ? `deleted · ${r.path}` : `${relativeTime(r.opened, Date.now())} · ${r.path}`,
      className: r.missing ? "deleted" : "",
      key: r.path,
      action: (visible) => void this.openRecent(r, visible),
      side: { icon: folderIcon(), title: "Show in folder", action: () => void this.showInFolder(r.path) },
    }));
    showContextMenu(anchor ? anchor.left : 40, anchor ? anchor.bottom + 4 : 40, [
      { label: "Open file…", hint: "Ctrl+O", action: () => void this.openDialog() },
      {
        label: "New print project…",
        detail: "Several documents printed one after another as one job",
        action: () => void this.newProject(),
      },
      null,
      ...(recent.length ? recent : [{ label: "No recent documents", disabled: true, action: () => {} }]),
    ]);
  }

  /**
   * Creates a print project with the documents shown side by side (or the
   * active one) and opens it; more documents are added in the project.
   */
  private async newProject(documents?: string[]): Promise<void> {
    const paths = documents ?? (this.panes.length > 1 ? this.panes : this.active ? [this.active] : []).filter((t) => this.printable(t.path)).map((t) => t.path);
    const folder = paths[0] ? dirname(paths[0]) : "";
    const path = await backend.pickSaveFile(folder ? `${folder}${folder.includes("\\") ? "\\" : "/"}Print project.${PROJECT_EXTENSION}` : `Print project.${PROJECT_EXTENSION}`, [
      { name: "Markdownz print project", extensions: [PROJECT_EXTENSION] },
    ]);
    if (!path) return;
    const file = extname(path) === PROJECT_EXTENSION ? path : `${path}.${PROJECT_EXTENSION}`;
    try {
      await backend.writeProject(file, serializeProject({ ...EMPTY_PROJECT, documents: paths }, file));
    } catch (e) {
      toast(`Cannot create the project: ${e}`, "warning");
      return;
    }
    this.selected.clear();
    await this.openFiles([file]);
  }

  private async openDialog(): Promise<void> {
    const paths = await backend.pickFiles(fileFilters(this.config));
    if (paths.length) await this.openFiles(paths);
  }

  // -------------------------------------------------------------- panes

  /** Shows the shown tabs side by side with dividers between them and hides all other tabs. */
  private layoutPanes(): void {
    const split = this.panes.length > 1;
    for (const t of this.tabs) {
      const i = this.panes.indexOf(t);
      t.frame.hidden = i < 0;
      t.frame.style.order = String(2 * i);
      t.frame.style.flexGrow = String(t.size);
      t.frame.classList.toggle("split", split);
      t.frame.classList.toggle("focused", split && t === this.active);
    }
    this.docs.querySelectorAll(".pane-divider").forEach((d) => d.remove());
    for (let i = 0; i < this.panes.length - 1; i++) {
      const divider = el("div", { className: "pane-divider", title: "Drag to resize, double-click for equal widths" });
      divider.style.order = String(2 * i + 1);
      divider.addEventListener("pointerdown", (e) => this.startPaneResize(i, divider, e));
      divider.addEventListener("dblclick", () => this.equalPanes());
      this.docs.append(divider);
    }
  }

  /** Shows `tab` in a new pane next to the active one (or just activates it when it is shown). */
  private async showSideBySide(tab: Tab): Promise<void> {
    if (!this.panes.includes(tab)) {
      if (this.panes.length >= MAX_PANES) {
        toast(`At most ${MAX_PANES} documents can be shown side by side.`);
        return;
      }
      const at = this.active ? this.panes.indexOf(this.active) + 1 : this.panes.length;
      tab.size = 1;
      this.panes.splice(at, 0, tab);
    }
    await this.activate(tab);
  }

  /** Removes a pane; its tab stays open. */
  private closePane(tab: Tab): void {
    const i = this.panes.indexOf(tab);
    if (i < 0 || this.panes.length < 2) return;
    this.panes.splice(i, 1);
    if (tab === this.active) {
      void this.activate(this.panes[Math.min(i, this.panes.length - 1)]);
    } else {
      this.layoutPanes();
      this.renderTabbar();
    }
    this.scheduleSave();
  }

  /** Shows `count` documents side by side: the active one, the other shown ones and the next tabs. */
  private setPaneCount(count: number): void {
    const active = this.active;
    if (!active) return;
    while (this.panes.length > count) {
      // Drop panes from the right, never the active one.
      const last = this.panes.length - 1;
      this.panes.splice(this.panes[last] === active ? last - 1 : last, 1);
    }
    const start = this.tabs.indexOf(this.panes[this.panes.length - 1]);
    for (let k = 1; k < this.tabs.length && this.panes.length < count; k++) {
      const t = this.tabs[(start + k) % this.tabs.length];
      if (!this.panes.includes(t)) this.panes.push(t);
    }
    if (this.panes.length < count) toast("Open more documents to show them side by side.");
    this.equalPanes();
    void this.activate(active);
  }

  private equalPanes(): void {
    for (const t of this.panes) t.size = 1;
    this.layoutPanes();
    this.scheduleSave();
  }

  private focusPane(dir: number): void {
    if (this.panes.length < 2 || !this.active) return;
    const i = this.panes.indexOf(this.active);
    void this.activate(this.panes[(i + dir + this.panes.length) % this.panes.length]);
  }

  /** Drags the divider after pane `i`; only the two neighbouring panes change width. */
  private startPaneResize(i: number, divider: HTMLElement, down: PointerEvent): void {
    const left = this.panes[i];
    const right = this.panes[i + 1];
    if (!left || !right) return;
    down.preventDefault();
    divider.setPointerCapture(down.pointerId);
    divider.classList.add("dragging");
    const from = left.frame.getBoundingClientRect().left;
    const width = left.frame.offsetWidth + right.frame.offsetWidth;
    const total = left.size + right.size;
    const move = (e: PointerEvent) => {
      const x = Math.min(width - MIN_PANE, Math.max(MIN_PANE, e.clientX - from));
      left.size = (total * x) / width;
      right.size = total - left.size;
      left.frame.style.flexGrow = String(left.size);
      right.frame.style.flexGrow = String(right.size);
    };
    const up = () => {
      divider.removeEventListener("pointermove", move);
      divider.removeEventListener("pointerup", up);
      divider.removeEventListener("pointercancel", up);
      divider.classList.remove("dragging");
      this.scheduleSave();
    };
    divider.addEventListener("pointermove", move);
    divider.addEventListener("pointerup", up);
    divider.addEventListener("pointercancel", up);
  }

  // --------------------------------------------------------- page view

  private printOptions(): PrintOptions {
    return { ...DEFAULT_PRINT_OPTIONS, ...this.config.print };
  }

  /** A print project has print settings of its own once it was printed; other documents use the common ones. */
  private printOptionsFor(tab: Tab): PrintOptions {
    return { ...this.printOptions(), ...tab.view?.printSettings?.() };
  }

  /** Lays the tab's document out as printed pages with the current print settings (when not done yet). */
  private async buildPages(tab: Tab): Promise<void> {
    const view = tab.view;
    if (!tab.pageMode || !view?.printPages) {
      tab.showMode();
      return;
    }
    if (!tab.pages) {
      tab.pages = new PageView({
        onScroll: () => this.scheduleSave(1000),
        pageMenu: (target, x, y) => this.showPageMenu(tab, target, x, y),
        removeOrphans: (orphans) => this.removeExceptions(tab.path, orphans),
        orientation: (action) => void this.markAction(tab, action),
        showMarks: () => this.config.orientationMarks !== false,
        sheetMenu: (sheet, x, y) => this.showSheetMenu(tab, sheet, x, y),
        sheetColumns: (sheet, first, last) => this.setSheetChoice(tab.path, sheet, { ...sheet.choice, area: columnsChoice(sheet, first, last) }),
      });
      tab.frame.append(tab.pages.element);
    }
    tab.pages.setLayout(this.session.pageColumns as PageColumns, tab.pageScale);
    tab.showMode();
    const options = this.printOptionsFor(tab);
    // Your settings of the document (and of the documents of a print project) change its pages too.
    const settings = [tab.path, ...(view.sources?.() ?? [])].map((p) => this.config.pageExceptions?.[p] ?? null).map((d) => d && [d.items, d.crop ?? null]);
    const key = `${tab.version}:${pageViewKey(options)}:${JSON.stringify(settings)}`;
    if (tab.pages.key === key) return;
    try {
      await tab.pages.build(view, options, key);
    } catch (e) {
      toast(`Cannot show the pages: ${e}`);
    }
  }

  private togglePageView(): void {
    const tab = this.active;
    if (!tab?.view?.printPages) {
      toast("This document has no page view.");
      return;
    }
    tab.saveScroll();
    tab.pageMode = !tab.pageMode;
    if (tab.pageMode) void this.buildPages(tab);
    else tab.showMode();
    this.afterShow(tab);
    this.renderTabbar();
    tab.scroller?.focus({ preventScroll: true });
    this.scheduleSave();
  }

  /** Sheets per row in the page view; choosing it also switches the active tab to the page view. */
  private setPageColumns(columns: PageColumns): void {
    this.session.pageColumns = columns;
    for (const t of this.panes) t.pages?.setLayout(columns, t.pageScale);
    if (this.active && !this.active.pageMode) this.togglePageView();
    this.scheduleSave();
  }

  /** Print settings changed: rebuild the shown page views (the others rebuild when shown). */
  private printSettingsChanged(): void {
    clearTimeout(this.pagesTimer);
    this.pagesTimer = window.setTimeout(() => {
      for (const t of this.panes) if (t.pageMode) void this.buildPages(t);
    }, 400);
  }

  /**
   * Right click on a page: turn it (your exception, stored on this computer)
   * or copy a marker for the file. Every entry says what wins over what.
   */
  private showPageMenu(tab: Tab, target: OrientationTarget, x: number, y: number): void {
    const check = (on: boolean) => (on ? "checked" : "unchecked");
    const set = (orientation: Orientation | null) => () => this.setException(tab.path, target, orientation);
    // What decides without your exception: a marker in the file, the file's page setup (Excel), or the print settings.
    const fromFile = target.marker
      ? { orientation: target.marker, text: "marker in the file" }
      : target.file
        ? { orientation: target.file, text: "page setup in the file" }
        : undefined;
    const yours = (o: Orientation) =>
      fromFile && fromFile.orientation !== o ? `Your exception, overrides the ${fromFile.orientation} ${fromFile.text}` : "Your exception, saved on this computer";
    const automatic = fromFile?.orientation ?? target.automatic;
    // Markers are written only into Markdown files; other formats shown as Markdown keep your exceptions.
    const inFile = !!tab.format?.markersInFile;
    const copy = (o: Orientation) => () => {
      void navigator.clipboard.writeText(`<!-- markdownz: ${o} -->`);
      toast(`Marker copied. Paste it on its own line right above the ${target.label.split(" ")[0]} in the .md file (Open with… to edit).`);
    };
    const items: (MenuItem | null)[] = [
      { label: target.label, detail: `Now: ${target.reason}`, disabled: true, action: () => {} },
      null,
    ];
    if (!target.turnable) {
      items.push({ label: "Every page is landscape", detail: "Orientation: Landscape in the print settings", disabled: true, action: () => {} });
    } else {
      items.push(
        { label: "Landscape page", detail: yours("landscape"), className: check(target.local === "landscape"), action: set("landscape") },
        { label: "Portrait page", detail: `${yours("portrait")}; wide content is shrunk`, className: check(target.local === "portrait"), action: set("portrait") },
        {
          label: `Automatic (${automatic})`,
          detail: fromFile ? `Follows the ${fromFile.orientation} ${fromFile.text}` : "Follows the print settings",
          className: check(!target.local),
          action: set(null),
        },
      );
    }
    // Your page break, for every format (Excel, Word, … cannot take markers).
    items.push(null, {
      label: "Page break above",
      detail: target.localBreak ? "Your page break, saved on this computer; click to remove it" : `Your page break above ${target.label}, saved on this computer`,
      className: check(!!target.localBreak),
      action: () => this.setPageBreak(tab.path, target.anchor, target.label, !target.localBreak),
    });
    // Markers written into the file, above the block (the same as the marks' buttons do).
    const add = (value: string) => () => void this.markAction(tab, { type: "insert", before: target.line, text: `<!-- markdownz: ${value} -->` });
    const above = `Writes a line into the .md file right above ${target.label}`;
    if (target.line >= 0 && inFile) {
      items.push(
        null,
        { label: "Add landscape marker above", detail: above, disabled: !target.turnable, action: add("landscape") },
        { label: "Add portrait marker above", detail: above, disabled: !target.turnable, action: add("portrait") },
        { label: "Add page break above", detail: above, action: add("page break") },
      );
    }
    if (inFile) {
      items.push(
        null,
        { label: "Copy landscape marker", detail: "<!-- markdownz: landscape --> for the .md file; travels with the document", action: copy("landscape") },
        { label: "Copy portrait marker", detail: "<!-- markdownz: portrait -->; your exception here still wins over it", action: copy("portrait") },
      );
    }
    items.push(
      null,
      { label: "Print settings…", detail: "Wide tables, smallest text, table headers", action: () => this.print() },
    );
    showContextMenu(x, y, items);
  }

  /** Sets or removes your page break above a block of a document (stored on this computer). */
  private setPageBreak(path: string, anchor: BlockAnchor, label: string, on: boolean): void {
    const all = { ...this.config.pageExceptions };
    const items = (all[path]?.items ?? []).filter((e) => !(e.pageBreak && sameAnchor(e.anchor, anchor)));
    if (on) items.push({ anchor, pageBreak: true, label });
    const doc = withItems(all[path], items);
    if (doc) all[path] = doc;
    else delete all[path];
    void this.updateConfig({ ...this.config, pageExceptions: all }).then(() => this.refreshPageViews(path));
    toast(on ? `Page break above ${label} (your exception on this computer).` : `Your page break above ${label} removed.`);
  }

  /**
   * The tag above an Excel sheet: which part of it is shown, on screen and on
   * paper alike, and how it fits the paper. Your choice is kept on this computer
   * for the sheet (by its name) and wins over the print settings.
   */
  private showSheetMenu(tab: Tab, sheet: SheetState, x: number, y: number): void {
    const check = (on: boolean) => (on ? "checked" : "unchecked");
    const set = (choice: SheetChoice) => () => this.setSheetChoice(tab.path, sheet, { ...sheet.choice, ...choice });
    const custom = sheet.choice.area && sheet.choice.area !== "printArea" && sheet.choice.area !== "all" ? sheet.choice.area : undefined;
    const settingsText = sheet.settings === "printArea" ? "Print area (when set)" : "Whole sheet";
    const automatic = sheet.settings === "printArea" && sheet.printArea ? `print area ${sheet.printArea}` : `whole sheet ${sheet.whole}`;
    // Without your choice: "fit to 1 page" of the file's page setup, or the page width.
    const fileFit = sheet.fileFit;
    showContextMenu(x, y, [
      { label: `Sheet “${sheet.name}”`, detail: `Now: ${sheet.crop ? sheet.shown : `whole sheet ${sheet.whole}`}${sheet.source === "yours" ? " (your choice)" : " (print settings)"}`, disabled: true, action: () => {} },
      null,
      {
        label: sheet.printArea ? `Print area ${sheet.printArea}` : "Print area",
        detail: sheet.printArea ? "Set in Excel; your choice for this sheet" : "The sheet has no print area set in Excel",
        disabled: !sheet.printArea,
        className: check(sheet.choice.area === "printArea"),
        action: set({ area: "printArea" }),
      },
      { label: `Whole sheet ${sheet.whole}`, detail: "Your choice for this sheet", className: check(sheet.choice.area === "all"), action: set({ area: "all" }) },
      { label: custom ? `Range ${custom}…` : "Range…", detail: "Your own part of the sheet, e.g. B3:K40", className: check(!!custom), action: () => this.askSheetRange(tab, sheet) },
      { label: `Automatic (${automatic})`, detail: `Follows the print settings: Excel sheets: ${settingsText}`, className: check(!sheet.choice.area), action: set({ area: undefined }) },
      null,
      { label: "Paper: page width", detail: "Scaled to the width of the page, continues on further pages", className: check(sheet.choice.fit === "width"), action: set({ fit: "width" }) },
      { label: "Paper: one page", detail: "Scaled onto a single page", className: check(sheet.choice.fit === "page"), action: set({ fit: "page" }) },
      {
        label: `Paper: automatic (${fileFit ? "one page" : "page width"})`,
        detail: fileFit ? "Follows the page setup in the file (fit to 1 page)" : "Scaled to the page width",
        className: check(!sheet.choice.fit),
        action: set({ fit: undefined }),
      },
    ]);
  }

  /** Asks for a range of the sheet to show (like B3:K40). */
  private askSheetRange(tab: Tab, sheet: SheetState): void {
    const input = el("input", { type: "text", value: sheet.choice.area && sheet.choice.area.includes(":") ? sheet.choice.area : sheet.shown, spellcheck: false });
    const error = el("p", { className: "mdz-hint" });
    const ok = el("button", { className: "primary", textContent: "Show" });
    const cancel = el("button", { textContent: "Cancel" });
    const layer = openModal(
      `Part of sheet “${sheet.name}”`,
      el(
        "div",
        {},
        el("p", { textContent: `Cells to show and print, e.g. B3:K40. The sheet has ${sheet.whole}${sheet.printArea ? `, its print area is ${sheet.printArea}` : ""}.` }),
        input,
        error,
        el("div", { className: "mdz-print-buttons" }, el("span", { className: "spacer" }), cancel, ok),
      ),
    );
    const apply = () => {
      const range = parseRangeText(input.value);
      if (!range) {
        error.textContent = "Not a range of cells; write it like B3:K40.";
        return;
      }
      layer.close();
      this.setSheetChoice(tab.path, sheet, { ...sheet.choice, area: rangeText(range) });
    };
    ok.addEventListener("click", apply);
    cancel.addEventListener("click", () => layer.close());
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") apply();
    });
    input.focus();
    input.select();
  }

  /** Stores your choice for an Excel sheet (or removes it when empty). */
  private setSheetChoice(path: string, sheet: SheetState, choice: SheetChoice): void {
    const anchor: BlockAnchor = { tag: "table", heading: "", hash: "", key: sheet.key };
    const all = { ...this.config.pageExceptions };
    const items = (all[path]?.items ?? []).filter((e) => !((e.area || e.fit) && sameAnchor(e.anchor, anchor)));
    const kept: SheetChoice = {};
    if (choice.area) kept.area = choice.area;
    if (choice.fit) kept.fit = choice.fit;
    if (kept.area || kept.fit) items.push({ anchor, ...kept, label: `sheet “${sheet.name}”` });
    const doc = withItems(all[path], items);
    if (doc) all[path] = doc;
    else delete all[path];
    void this.updateConfig({ ...this.config, pageExceptions: all }).then(() => this.refreshPageViews(path));
    const area = !kept.area ? "automatic" : kept.area === "printArea" ? "print area" : kept.area === "all" ? "whole sheet" : kept.area;
    toast(`Sheet “${sheet.name}”: ${area}${kept.fit ? `, ${kept.fit === "page" ? "one page" : "page width"} on paper` : ""} (your choice on this computer).`);
  }

  /** Stores (or removes, with null) your orientation exception for a block of a document. */
  private setException(path: string, target: Pick<OrientationTarget, "anchor" | "label" | "marker" | "file">, orientation: Orientation | null): void {
    const all = { ...this.config.pageExceptions };
    // Page breaks and sheet views of the block stay.
    const items = (all[path]?.items ?? []).filter((e) => !e.orientation || !sameAnchor(e.anchor, target.anchor));
    if (orientation) items.push({ anchor: target.anchor, orientation, label: target.label });
    const doc = withItems(all[path], items);
    if (doc) all[path] = doc;
    else delete all[path];
    // The views read the exceptions from the config once it is applied.
    void this.updateConfig({ ...this.config, pageExceptions: all }).then(() => this.refreshPageViews(path));
    toast(
      orientation
        ? `${target.label}: ${orientation} page (your exception on this computer).`
        : `${target.label}: automatic again (${target.marker ? "marker in the file" : target.file ? "page setup in the file" : "print settings"}).`,
    );
  }

  /** Stores (or removes, with null) the crop window of the pages of a document (PDF). */
  private setCrop(path: string, crop: Crop | null): void {
    const all = { ...this.config.pageExceptions };
    const doc: DocExceptions = { ...all[path], used: Date.now(), items: all[path]?.items ?? [] };
    if (crop) doc.crop = crop;
    else delete doc.crop;
    if (doc.items.length || doc.crop) all[path] = doc;
    else delete all[path];
    void this.updateConfig({ ...this.config, pageExceptions: all }).then(() => this.refreshPageViews(path));
    toast(crop ? `Crop window: ${cropText(crop)}. Printed pages show only this window of every page (your setting on this computer).` : "Crop window removed: whole pages are printed again.");
  }

  private removeExceptions(path: string, remove: LocalException[]): void {
    const all = { ...this.config.pageExceptions };
    const gone = (e: LocalException) => remove.some((r) => sameAnchor(r.anchor, e.anchor) && r.orientation === e.orientation && !!r.pageBreak === !!e.pageBreak);
    const items = (all[path]?.items ?? []).filter((e) => !gone(e));
    const doc = withItems(all[path], items);
    if (doc) all[path] = doc;
    else delete all[path];
    void this.updateConfig({ ...this.config, pageExceptions: all }).then(() => this.refreshPageViews(path));
    toast(`Removed ${remove.length} exception${remove.length > 1 ? "s" : ""} that no longer matched.`);
  }

  /** Rebuilds the shown page views showing a document, also within a print project (after its settings changed). */
  private refreshPageViews(path: string): void {
    for (const t of this.panes) {
      if (t.pageMode && (samePath(t.path, path) || t.view?.sources?.().some((p) => samePath(p, path)))) void this.buildPages(t);
    }
  }

  /** A document without settings that has the content of one whose file is gone: its settings move with it. */
  private async followMoved(tab: Tab): Promise<void> {
    const path = tab.path;
    const all = this.config.pageExceptions ?? {};
    if (!tab.format || all[path]) return;
    const exists = (p: string) => backend.resolvePath(p).then(() => true, () => false);
    const old = await this.viewStore.moved(path, all, exists);
    if (!old || this.config.pageExceptions?.[path]) return;
    const next = { ...this.config.pageExceptions, [path]: { ...all[old], used: Date.now() } };
    delete next[old];
    await this.updateConfig({ ...this.config, pageExceptions: next });
    this.refreshTab(tab);
    toast(`Your view settings followed the document from ${old}.`);
  }

  /** Keeps the exceptions of a document that is still used; old ones are pruned at start. */
  private touchExceptions(path: string): void {
    const doc = this.config.pageExceptions?.[path];
    if (!doc || Date.now() - doc.used < 24 * 3600 * 1000) return;
    this.config = { ...this.config, pageExceptions: { ...this.config.pageExceptions, [path]: { ...doc, used: Date.now() } } };
    void this.persistConfig();
  }

  /** The toolbar's view menu: documents side by side and the page view. */
  private showViewMenu(): void {
    const anchor = this.tabbar.querySelector<HTMLElement>(".view-button")?.getBoundingClientRect();
    const tab = this.active;
    const check = (on: boolean) => (on ? "checked" : "unchecked");
    const count = this.panes.length;
    const columns = this.session.pageColumns;
    const canPage = !!tab?.view?.printPages;
    showContextMenu(anchor ? anchor.right - 280 : 40, anchor ? anchor.bottom + 4 : 40, [
      { label: "One document", hint: count > 1 ? "Ctrl+\\" : undefined, className: check(count <= 1), disabled: !tab, action: () => this.setPaneCount(1) },
      ...[2, 3, 4].map((n) => ({
        label: `${n} documents side by side`,
        hint: n === 2 && count <= 1 ? "Ctrl+\\" : undefined,
        className: check(count === n),
        disabled: !tab,
        action: () => this.setPaneCount(n),
      })),
      null,
      { label: "Continuous", className: check(!!tab && !tab.pageMode), disabled: !tab, action: () => tab?.pageMode && this.togglePageView() },
      { label: "Pages as printed", hint: "Ctrl+Shift+P", className: check(!!tab?.pageMode), disabled: !canPage, action: () => !tab?.pageMode && this.togglePageView() },
      ...([0, 1, 2, 3, 4] as PageColumns[]).map((n) => ({
        label: n ? `${n} ${n === 1 ? "sheet" : "sheets"} per row` : "As many sheets per row as fit",
        className: `indent ${check(!!tab?.pageMode && columns === n)}`,
        disabled: !canPage,
        action: () => this.setPageColumns(n),
      })),
      { label: "Print settings…", detail: "Paper, pages per sheet, margins", className: "indent", disabled: !canPage, action: () => this.print() },
      null,
      {
        label: "Width ruler",
        detail: "Stops for the text width and for wide tables, diagrams, images",
        className: check(this.config.ruler !== false),
        action: () => void this.updateConfig({ ...this.config, ruler: this.config.ruler === false }),
      },
      {
        label: "Show orientation marks",
        detail: "Where pages turn landscape and why: markers, rules, your exceptions (never printed)",
        className: check(this.config.orientationMarks !== false),
        action: () => void this.updateConfig({ ...this.config, orientationMarks: this.config.orientationMarks === false }),
      },
      null,
      {
        label: "Folder of your view settings",
        detail: "One readable file per document: exceptions, page breaks, sheet parts, crop windows",
        disabled: !backend.inTauri,
        action: () => void backend.viewsFolder().then((dir) => backend.openFolder(dir)),
      },
    ]);
  }

  // ---------------------------------------------------------- rendering

  private async renderTab(tab: Tab, scroll: ScrollMode): Promise<void> {
    const node = tab.history.current;
    const token = ++tab.token;
    const previousScroll = tab.view?.element.scrollTop ?? 0;
    const format = formatFor(node.path, this.config);
    let title: string | undefined;
    let error: unknown = null;
    let offer: PluginManifest | null = null;

    if (!format) {
      error = new Error(`No viewer is enabled for .${extname(node.path) || "(no extension)"} files.`);
      offer = await plugins.availableFor(node.path, this.config).catch(() => null);
    } else {
      // Views need to be in the DOM while loading (e.g. PDF layout measures its container).
      if (!tab.view || tab.format !== format) {
        // A picture opened in a new tab starts fitted to the window, not at the preset zoom of documents.
        if (format.fitsWindow && tab.version === 0) tab.flowScale = 1;
        tab.setView(format.createView(this.viewHost(tab)), format);
      }
      try {
        ({ title } = await tab.view!.load(node.path, this.viewContext(tab)));
      } catch (e) {
        error = e;
      }
    }
    if (token !== tab.token) return;
    if (error && offer) {
      const plugin = offer;
      tab.setView(
        new ErrorView(node.path, error, `The ${plugin.name} plugin can show it: ${plugin.description} (${plugins.formatSize(plugin.size)} download, signed by Markdownz).`, {
          label: `Install the ${plugin.name} plugin`,
          run: async () => {
            await plugins.install(plugin);
            this.pluginsChanged();
          },
        }),
        null,
      );
    } else if (error) {
      tab.setView(new ErrorView(node.path, error, "Use “Open with…” (Ctrl+Shift+O) to open it in another application."), null);
    } else {
      node.title = title;
      this.session.recent = touchRecent(this.session.recent, node.path, title, Date.now());
    }
    tab.version++;
    tab.renderedNode = node.id;
    tab.stale = false;
    tab.zoom = tab.flowScale;

    const element = tab.view!.element;
    if (scroll === "keep") element.scrollTop = previousScroll;
    else if (scroll === "restore") element.scrollTop = node.scroll;
    else if (scroll === "top") element.scrollTop = 0;
    else if (!tab.view!.scrollToFragment(scroll.hash)) element.scrollTop = 0;
    void this.buildPages(tab);

    if (tab === this.active) this.afterShow(tab);
    this.renderTabbar();
    this.updateWatch();
    this.scheduleSave();
  }

  private viewHost(tab: Tab) {
    return {
      followLink: (href: string, newTab: boolean) => {
        if (tab === this.active) void this.followLink(href, newTab);
      },
      onScroll: () => {
        tab.saveScroll();
        if (tab === this.active && tab.view) this.toc.sync(tab.view);
        this.scheduleSave(1000);
      },
      orientation: (action: MarkAction) => void this.markAction(tab, action),
      orientationMenu: (target: OrientationTarget, x: number, y: number) => this.showPageMenu(tab, target, x, y),
      sheetMenu: (sheet: SheetState, x: number, y: number) => this.showSheetMenu(tab, sheet, x, y),
      sheetColumns: (sheet: SheetState, first: number, last: number) => this.setSheetChoice(tab.path, sheet, { ...sheet.choice, area: columnsChoice(sheet, first, last) }),
      crop: (crop: Crop | null) => this.setCrop(tab.path, crop),
      notify: (message: string) => toast(message, "warning"),
      project: {
        open: (path: string) => void this.openFiles([path]),
        pick: () => backend.pickFiles(fileFilters(this.config)),
        openDocuments: () => this.tabs.filter((t) => t !== tab && t.view?.printPages).map((t) => t.path),
        notify: (message: string) => toast(message, "warning"),
      },
    };
  }

  /**
   * An action on an orientation mark in the continuous view. Markers live in
   * the file: only their own line is moved, changed, added or removed, and only
   * while the file is unchanged since it was shown. Your exceptions live in the
   * config. Ctrl+Z undoes the last file edit.
   */
  private async markAction(tab: Tab, action: MarkAction): Promise<void> {
    if (action.type === "undo") {
      setGhost(null);
      await this.undoMarkEdit();
      return;
    }
    // A label that disappears stays a moment as a ghost: one more click brings it back.
    setGhost(action.ghost ?? null);
    if (action.type === "local") {
      this.setException(tab.path, { anchor: action.anchor, label: action.label }, action.orientation);
      return;
    }
    if (action.type === "break") {
      this.setPageBreak(tab.path, action.anchor, action.label, action.on);
      return;
    }
    if (action.type === "move-break") {
      const all = { ...this.config.pageExceptions };
      const items = (all[tab.path]?.items ?? []).filter((e) => !(e.pageBreak && (sameAnchor(e.anchor, action.from) || sameAnchor(e.anchor, action.to))));
      items.push({ anchor: action.to, pageBreak: true, label: action.label });
      all[tab.path] = withItems(all[tab.path], items)!;
      void this.updateConfig({ ...this.config, pageExceptions: all }).then(() => this.refreshPageViews(tab.path));
      toast(`Your page break moved above ${action.label}.`);
      return;
    }
    if (action.type === "reanchor") {
      const all = { ...this.config.pageExceptions };
      const items = (all[tab.path]?.items ?? []).filter((e) => !e.orientation || (!sameAnchor(e.anchor, action.from) && !sameAnchor(e.anchor, action.to)));
      items.push({ anchor: action.to, orientation: action.orientation, label: action.label });
      all[tab.path] = withItems(all[tab.path], items)!;
      void this.updateConfig({ ...this.config, pageExceptions: all }).then(() => this.refreshPageViews(tab.path));
      toast(`Your exception moved to ${action.label}.`);
      return;
    }
    if (!tab.format?.markersInFile) {
      toast("Markers are written only into Markdown files; right-click the block for your exception instead.", "warning");
      return;
    }
    let before: string;
    try {
      before = (await backend.readDoc(tab.path)).content;
    } catch (e) {
      toast(`Cannot read ${basename(tab.path)}: ${e}`, "warning");
      return;
    }
    const count = before.split(/\r?\n/).length;
    const at = (line: number) => (line < 0 ? count : line);
    const lines = before.split(/\r?\n/);
    const touched = "line" in action ? [action.line] : action.type === "remove-lines" ? action.lines : [];
    if (touched.some((line) => !isMarkerLine(lines[line] ?? ""))) {
      toast("The file changed since it was shown; it is reloaded, try again.", "warning");
      void this.renderTab(tab, "keep");
      return;
    }
    const after =
      action.type === "move"
        ? moveLine(before, action.line, at(action.before))
        : action.type === "remove"
          ? removeLine(before, action.line)
          : action.type === "remove-lines"
            ? // From the bottom up, so the line numbers above stay valid.
              [...action.lines].sort((a, b) => b - a).reduce((text, line) => removeLine(text, line), before)
            : action.type === "replace"
              ? replaceLine(before, action.line, action.text)
              : insertLine(before, at(action.before), action.text);
    if (!onlyMarkersChanged(before, after)) {
      toast("Markdownz only changes marker lines; this edit would change more, so it was not made.", "warning");
      return;
    }
    try {
      await backend.editDoc(tab.path, before, after);
    } catch (e) {
      toast(`Cannot change ${basename(tab.path)}: ${e}. For a read-only file, use your exception instead (right-click a page in the page view).`, "warning");
      return;
    }
    this.markUndo.push({ path: tab.path, before, after });
    this.markUndo = this.markUndo.slice(-20);
    const done = { move: "Marker moved", remove: "Marker removed", "remove-lines": "Markers removed", replace: "Marker changed", insert: "Marker added" }[action.type];
    toast(`${done} in ${basename(tab.path)} — Ctrl+Z to undo.`);
    // The file watcher reloads the document; do it now as well for a quick update.
    void this.renderTab(tab, "keep");
  }

  /** Undoes the last marker edit of the active document (only while the file is as it was left). */
  private async undoMarkEdit(): Promise<void> {
    const tab = this.active;
    const last = this.markUndo.at(-1);
    if (!tab || !last || !samePath(last.path, tab.path)) return;
    try {
      const current = (await backend.readDoc(tab.path)).content;
      if (current !== last.after) {
        toast("The file changed since the marker edit; nothing to undo.", "warning");
        this.markUndo.pop();
        return;
      }
      await backend.editDoc(tab.path, last.after, last.before);
      this.markUndo.pop();
      toast("Marker edit undone.");
      void this.renderTab(tab, "keep");
    } catch (e) {
      toast(`Cannot undo: ${e}`, "warning");
    }
  }

  private afterShow(tab: Tab): void {
    if (!tab.view) return;
    if (tab.paged) this.toc.build([], "The outline is available in the continuous view (Ctrl+Shift+P).");
    else {
      this.toc.build(tab.view.outline({ lists: true }));
      this.toc.sync(tab.view);
    }
    this.finder.refresh();
    void backend.setWindowTitle(`${tab.title} — Markdownz`);
  }

  /** Theme or settings changed: refresh the shown views now, the others when shown. */
  /** After plugins were installed, updated or removed: tabs whose format changed show their document again. */
  private pluginsChanged(): void {
    for (const tab of this.tabs) if (tab.format !== formatFor(tab.path, this.config)) tab.stale = true;
    for (const tab of this.panes) if (tab.stale) void this.renderTab(tab, "keep");
    this.renderTabbar();
  }

  private rerenderAll(): void {
    for (const tab of this.tabs) tab.stale = true;
    for (const tab of this.panes) this.refreshTab(tab);
  }

  private refreshTab(tab: Tab): void {
    if (!tab.view || !tab.format) return;
    if (formatFor(tab.path, this.config) !== tab.format) {
      void this.renderTab(tab, "keep");
      return;
    }
    const scroll = tab.view.element.scrollTop;
    void tab.view.refresh(this.viewContext(tab)).then(() => {
      tab.stale = false;
      tab.version++;
      tab.view!.element.scrollTop = scroll;
      void this.buildPages(tab);
      if (tab === this.active) this.afterShow(tab);
    });
  }

  private reload(): void {
    if (this.active) void this.renderTab(this.active, "keep");
  }

  /** Called by the file watcher; debounced because editors often write in several steps. */
  private onDocChanged(path: string): void {
    const key = path.toLowerCase();
    clearTimeout(this.changeTimers.get(key));
    this.changeTimers.set(
      key,
      window.setTimeout(async () => {
        this.changeTimers.delete(key);
        for (const tab of this.tabs.filter((t) => samePath(t.path, path))) {
          // A save may briefly remove the file; give it a moment before reloading.
          await backend.resolvePath(tab.path).catch(() => new Promise((r) => setTimeout(r, 300)));
          if (this.panes.includes(tab)) await this.renderTab(tab, "keep");
          else tab.stale = true;
        }
      }, 150),
    );
  }

  private updateWatch(): void {
    const paths = [...new Set(this.tabs.map((t) => t.path))];
    const key = paths.join("\n");
    if (key === this.watched) return;
    this.watched = key;
    void backend.watchDocs(paths);
  }

  // --------------------------------------------------------- navigation

  private async followLink(href: string, newTab: boolean): Promise<void> {
    const tab = this.active;
    if (!tab) return;
    const target = classifyLink(href, tab.path, this.isViewable);
    if (!target) return;
    try {
      switch (target.kind) {
        case "anchor":
          this.jumpInDocument(tab, target.id);
          break;
        case "external":
          await this.openWebLink(target.url);
          break;
        case "file":
          toast(`No viewer for this file type, showing it in the file manager: ${basename(target.path)}`);
          await backend.revealFile(target.path);
          break;
        case "doc":
          if (newTab) await this.openFile(target.path);
          else await this.navigate(tab, target.path, target.hash);
          break;
      }
    } catch (e) {
      toast(`Cannot open ${href}: ${e}`);
    }
  }

  private async navigate(tab: Tab, path: string, hash: string): Promise<void> {
    const canonical = await backend.resolvePath(path);
    if (samePath(canonical, tab.path)) {
      if (hash) this.jumpInDocument(tab, hash);
      return;
    }
    tab.saveScroll();
    tab.history.navigate(canonical);
    await this.renderTab(tab, hash ? { hash } : "top");
  }

  /** Where the last click was, for the menu of a clicked web link. */
  private lastClick = { x: 0, y: 0, time: 0 };

  /**
   * A web link: opened right away in the browser chosen in Settings, or a menu
   * offers the default browser, the installed browsers and copying the link.
   * mailto: links always go to the mail program.
   */
  private async openWebLink(url: string): Promise<void> {
    const choice = this.config.webLinks ?? "ask";
    if (/^mailto:/i.test(url) || choice === "default") return backend.openExternal(url);
    if (choice !== "ask") {
      try {
        return await backend.openExternal(url, choice);
      } catch (e) {
        toast(`The browser from Settings cannot open it (${e}); opening the default browser`, "warning");
        return backend.openExternal(url);
      }
    }
    const installed = await backend.browsers();
    // At the click, or below the link reached with the keyboard.
    let { x, y } = this.lastClick;
    if (Date.now() - this.lastClick.time > 1500) {
      const r = (document.activeElement as HTMLElement | null)?.getBoundingClientRect();
      x = r ? r.left : 40;
      y = r ? r.bottom + 4 : 40;
    }
    const open = (browser?: string) => () => void backend.openExternal(url, browser).catch((e) => toast(`Cannot open ${url}: ${e}`, "warning"));
    showContextMenu(x, y, [
      { label: "Open in the default browser", detail: url.length > 80 ? `${url.slice(0, 79)}…` : url, action: open() },
      ...installed.map((b) => ({ label: `Open in ${b.name}`, action: open(b.id) })),
      null,
      {
        label: "Copy link",
        action: () =>
          void navigator.clipboard.writeText(url).then(
            () => toast("Link copied"),
            (e) => toast(`Cannot copy: ${e}`),
          ),
      },
      { label: "Open web links without asking…", hint: "Settings", action: () => this.openSettings("links") },
    ]);
  }

  /** The last Tab press: when and in which part of the window it started (two quick presses jump between the parts). */
  private lastTab = { time: 0, zone: "none" as FocusZone };

  /** Which part of the window has the keyboard focus. */
  private focusZone(): FocusZone {
    const e = document.activeElement as HTMLElement | null;
    if (!e || e === document.body || e.classList.contains("doc-view") || e.classList.contains("pdf-view")) return "none";
    if (e.closest("#tabbar")) return "bar";
    if (e.closest(".mdz-orient-layer")) return "service";
    if (e.closest("#docs")) return "doc";
    return "other";
  }

  /** The controls of the document in the active tab that the keyboard can reach: its own (links, …) or the service ones (page break buttons). */
  private documentControls(service: boolean): { view: HTMLElement | null; controls: HTMLElement[] } {
    const view = (this.active?.paged ? this.active.pages?.element : this.active?.view?.element) ?? null;
    if (!view) return { view, controls: [] };
    const controls = reachable(view).filter((x) => !!x.closest(".mdz-orient-layer") === service);
    return { view, controls };
  }

  /** The controls of one part of the window, in the order Tab goes through them. */
  private zoneControls(zone: FocusZone): HTMLElement[] {
    if (zone === "bar") return reachable(this.tabbar);
    if (zone === "doc" || zone === "service") return this.documentControls(zone === "service").controls;
    return [];
  }

  /** Tab inside one part of the window: on to the next control of that part, from the last one round to the first. */
  private cycleIn(zone: FocusZone, back: boolean): boolean {
    const list = this.zoneControls(zone);
    if (!list.length) return false;
    const current = document.activeElement as HTMLElement | null;
    // A tab moved to with the arrows is not a Tab stop itself; it stands for the tabs.
    let i = list.findIndex((x) => x === current || (current?.classList.contains("tab") && x.classList.contains("tab")));
    if (i < 0) i = back ? 0 : -1;
    list[(i + (back ? -1 : 1) + list.length) % list.length].focus();
    return true;
  }

  /** The first link (or other control) of the document in the active tab, or the document itself. */
  private focusDocument(): boolean {
    const { view, controls } = this.documentControls(false);
    if (!view) return false;
    (controls[0] ?? view).focus();
    return true;
  }

  /** The first service button of the document (page breaks of the print view); false when there is none. */
  private focusService(): boolean {
    const first = this.documentControls(true).controls[0];
    first?.focus();
    return !!first;
  }

  /** The first menu button of the bar (+, open), where the menus start. */
  private focusMenu(): boolean {
    const open = this.tabbar.querySelector<HTMLElement>(".open-button");
    open?.focus();
    return !!open;
  }

  /**
   * Tab with the keyboard: with nothing focused Tab goes to the first link of
   * the document and Shift+Tab to the first menu (+; Shift+Tab again reaches
   * the tabs). Inside the document, the menus or the service marks of the
   * document (page breaks), Tab goes round that part only. Two quick Tab
   * presses jump to the next part: document → menus → service marks (when
   * shown) → document. Returns whether the key was used here.
   */
  private keyboardTab(back: boolean): boolean {
    const now = Date.now();
    const zone = this.focusZone();
    const quick = now - this.lastTab.time <= doubleTabMs(this.config);
    const started = quick ? this.lastTab.zone : zone;
    this.lastTab = { time: quick ? 0 : now, zone };
    if (quick && !back) {
      if (started === "doc") return this.focusMenu();
      if (started === "bar") return this.focusService() || this.focusDocument();
      if (started === "service") return this.focusDocument();
    }
    if (zone === "none") return back ? this.focusMenu() : this.focusDocument();
    return this.cycleIn(zone, back);
  }

  /** F7: the ring around the link or button the keyboard is on (Tab, Enter) is shown or hidden; remembered on this computer. */
  private toggleFocusRing(): void {
    const off = document.documentElement.classList.toggle("mdz-focus-off");
    try {
      localStorage.setItem("mdz.focusRing", off ? "off" : "on");
    } catch {
      /* not remembered */
    }
    toast(off ? "Keyboard focus is not highlighted (F7 shows it)" : "Keyboard focus is highlighted (F7 hides it)");
  }

  /** A link to a place in the shown document: scrolls there and adds the place to the history, so Back returns. */
  private jumpInDocument(tab: Tab, hash: string): void {
    const view = tab.view;
    if (!view) return;
    tab.saveScroll();
    if (!view.scrollToFragment(hash)) return;
    const node = tab.history.jump(hash);
    node.scroll = view.element.scrollTop;
    tab.renderedNode = node.id;
    this.renderTabbar();
    this.scheduleSave();
  }

  /**
   * Shows the current history node: only scrolls when it is the document already
   * shown (a jump inside it), otherwise loads and renders the document.
   */
  private async showCurrent(tab: Tab): Promise<void> {
    const node = tab.history.current;
    const shown = tab.history.node(tab.renderedNode);
    if (tab.view && tab.format && !tab.stale && shown && samePath(shown.path, node.path)) {
      tab.renderedNode = node.id;
      if (!tab.paged) tab.view.element.scrollTop = node.scroll;
      if (tab === this.active) this.toc.sync(tab.view);
      this.renderTabbar();
      this.scheduleSave();
      return;
    }
    await this.renderTab(tab, "restore");
  }

  private async back(): Promise<void> {
    const tab = this.active;
    if (!tab?.history.canBack) return;
    tab.saveScroll();
    tab.history.back();
    await this.showCurrent(tab);
  }

  private async forward(): Promise<void> {
    const tab = this.active;
    if (!tab?.history.canForward) return;
    const go = async (id: number) => {
      tab.saveScroll();
      tab.history.forward(id);
      await this.showCurrent(tab);
    };
    const options = tab.history.forwardOptions();
    if (options.length === 1) await go(options[0].id);
    else pickForward(options, (node) => void go(node.id));
  }

  private showHistory(): void {
    const tab = this.active;
    if (!tab) return;
    showHistoryTree(tab.history, (node) => {
      if (node.id === tab.history.current.id) return;
      tab.saveScroll();
      tab.history.goto(node.id);
      void this.showCurrent(tab);
    });
  }

  // ---------------------------------------------------------------- zoom

  private clampZoom(zoom: number): number {
    return Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom || 1)) * 100) / 100;
  }

  private applyZoom(zoom: number, announce = true): void {
    // Zoom belongs to the document in the active tab (pane) only.
    const tab = this.active;
    if (!tab) return;
    tab.scale = this.clampZoom(zoom);
    this.applyViewZoom(tab);
    this.renderTabbar();
    if (announce) toast(`${Math.round(tab.scale * 100)} %`);
    this.scheduleSave();
  }

  /** The zoom from the settings for the view the tab shows (continuous or page view). */
  private presetZoom(tab: Tab): number {
    if (tab.format?.fitsWindow && !tab.pageMode) return 1;
    return this.clampZoom((tab.pageMode ? this.config.zoomPages : this.config.zoomContinuous) ?? 1);
  }

  /**
   * The % button: a click goes back to the preset zoom, a double click to 100 %.
   * The click waits a moment so a double click does not jump to the preset first.
   */
  private zoomButton(tab: Tab | null): HTMLButtonElement {
    const preset = tab ? Math.round(this.presetZoom(tab) * 100) : 100;
    const b = el("button", {
      className: "bar-button",
      textContent: `${Math.round((tab?.scale ?? 1) * 100)} %`,
      title: `Zoom of this document — click: preset ${preset} % (Settings), double click: 100 %; Ctrl+0: 100 % ↔ preset; Ctrl+wheel or Ctrl+ +/− to change`,
      disabled: !tab,
    });
    let timer = 0;
    b.addEventListener("click", (e) => {
      if (e.detail > 1) return;
      clearTimeout(timer);
      timer = window.setTimeout(() => this.active && this.applyZoom(this.presetZoom(this.active)), 250);
    });
    b.addEventListener("dblclick", () => {
      clearTimeout(timer);
      this.applyZoom(1);
    });
    return b;
  }

  /** Ctrl+0: 100 % first (as in browsers); at 100 % already, the preset. */
  private resetZoom(): void {
    const tab = this.active;
    if (!tab) return;
    this.applyZoom(tab.scale !== 1 ? 1 : this.presetZoom(tab));
  }

  private applyViewZoom(tab: Tab): void {
    tab.view?.setZoom(tab.flowScale);
    tab.pages?.setLayout(this.session.pageColumns as PageColumns, tab.pageScale);
    tab.zoom = tab.flowScale;
  }

  // ------------------------------------------------------------ session

  private scheduleSave(delay = 300): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => void this.saveSession(), delay);
  }

  private async saveSession(): Promise<void> {
    clearTimeout(this.saveTimer);
    const tabs: HistoryState[] = this.tabs.map((t) => t.history.toJSON());
    this.session.tabs = tabs;
    this.session.active = this.active ? this.tabs.indexOf(this.active) : 0;
    this.session.panes = this.panes.map((t) => this.tabs.indexOf(t));
    this.session.paneSizes = this.panes.map((t) => Math.round(t.size * 1000) / 1000);
    this.session.pageTabs = this.tabs.flatMap((t, i) => (t.pageMode ? [i] : []));
    this.session.zooms = this.tabs.map((t) => t.flowScale);
    this.session.pageZooms = this.tabs.map((t) => t.pageScale);
    this.session.toc = this.toc.visible;
    await backend.saveState("session", this.session);
  }

  private async quit(): Promise<void> {
    await this.saveSession();
    await backend.closeWindow();
  }

  private print(): void {
    const tab = this.active;
    if (!tab?.view?.printPages) {
      toast("This document cannot be printed.");
      return;
    }
    const view = tab.view;
    if (view.setPrintSettings) {
      // A print project keeps its own print settings in its file.
      openPrintDialog(view, tab.title, this.printOptionsFor(tab), (options) => {
        const before = pageViewKey(this.printOptionsFor(tab));
        view.setPrintSettings!(options);
        if (pageViewKey(this.printOptionsFor(tab)) !== before && tab.pageMode) void this.buildPages(tab);
      });
      return;
    }
    const extras = {
      addToProject: (anchor: HTMLElement) => {
        const box = anchor.getBoundingClientRect();
        this.addToProjectMenu([tab.path], box.left, box.bottom + 4);
      },
    };
    openPrintDialog(view, tab.title, { ...DEFAULT_PRINT_OPTIONS, ...this.config.print }, (options) => {
      const before = pageViewKey(this.printOptions());
      this.config = { ...this.config, print: { ...options } };
      void this.persistConfig();
      if (pageViewKey(this.printOptions()) !== before) {
        this.printSettingsChanged();
        // The orientation marks follow the print settings too.
        for (const format of FORMATS) format.configure?.(this.config);
      }
    }, extras);
  }

  private async updateConfig(config: Config): Promise<void> {
    const themeChanged = config.theme !== this.config.theme;
    const settingsChanged =
      JSON.stringify([config.plugins, config.formats]) !== JSON.stringify([this.config.plugins, this.config.formats]);
    this.config = config;
    await this.persistConfig();
    // Cheap: also applies layout settings (wide objects, ruler) to the open views without re-rendering.
    for (const format of FORMATS) format.configure?.(config);
    for (const t of this.tabs) t.pages?.refreshMarks();
    if (themeChanged) setTheme(config.theme); // re-renders via the theme listener when needed
    if (settingsChanged) this.rerenderAll();
  }

  /** Saves the config; your view settings of documents go to their own files. */
  private async persistConfig(): Promise<void> {
    const { pageExceptions, ...rest } = this.config;
    await backend.saveState("config", rest);
    await this.viewStore.sync(pageExceptions ?? {});
  }

  // ------------------------------------------------------------------ UI

  private renderTabbar(): void {
    const tab = this.active;
    const button = (text: string, title: string, onClick: () => void, disabled = false) => {
      const b = el("button", { className: "bar-button", textContent: text, title, disabled });
      b.addEventListener("click", onClick);
      return b;
    };
    const branches = tab?.history.current.children.length ?? 0;
    const forward = button(branches > 1 ? `→${branches}` : "→", branches > 1 ? `Forward (${branches} branches) — Alt+→` : "Forward — Alt+→", () => void this.forward(), !branches);
    const openWith = button("↗", "Open with… — Ctrl+Shift+O", () => void this.showOpenWithMenu(), !tab);
    openWith.classList.add("open-with");

    const split = this.panes.length > 1;
    for (const t of this.panes) t.headTitle.textContent = t.paged ? `${t.title} · pages` : t.title;
    const items = this.tabs.map((t) => {
      const shown = split && this.panes.includes(t);
      const chosen = this.selected.has(t) && this.selected.size > 1;
      const item = el("div", {
        className: `tab${t === tab ? " active" : ""}${shown ? " shown" : ""}${chosen ? " selected" : ""}`,
        title: `${t.path}${shown ? " (shown side by side)" : ""}${chosen ? " · chosen: right-click to make a print project of the chosen tabs" : " · Ctrl+click to choose several tabs"}`,
      });
      item.setAttribute("role", "tab");
      item.setAttribute("aria-selected", String(t === tab));
      // One stop for all tabs (the active one); ← → move between them, Enter or Space shows one, Delete closes it.
      item.tabIndex = t === tab ? 0 : -1;
      item.addEventListener("keydown", (e) => {
        if (e.ctrlKey || e.altKey || e.metaKey) return;
        const all = [...this.tabbar.querySelectorAll<HTMLElement>(".tab")];
        const i = all.indexOf(item);
        if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") {
          const next = e.key === "Home" ? 0 : e.key === "End" ? all.length - 1 : i + (e.key === "ArrowLeft" ? -1 : 1);
          all[Math.max(0, Math.min(all.length - 1, next))]?.focus();
        } else if (e.key === "Enter" || e.key === " ") {
          this.tabFocusIndex = i;
          void this.activate(t);
        } else if (e.key === "Delete") {
          this.tabFocusIndex = Math.max(0, i - (i === all.length - 1 ? 1 : 0));
          this.closeTab(t);
        } else return;
        e.preventDefault();
        e.stopPropagation();
      });
      const close = el("button", { className: "tab-close", textContent: "×", title: "Close tab (Ctrl+W)", tabIndex: -1 });
      close.addEventListener("click", (e) => {
        e.stopPropagation();
        this.closeTab(t);
      });
      item.append(el("span", { className: "tab-title", textContent: t.title }), close);
      item.addEventListener("click", (e) => {
        if (e.ctrlKey || e.metaKey) {
          // The active tab counts as chosen when the first other tab is added.
          if (!this.selected.size && this.active && this.active !== t) this.selected.add(this.active);
          if (this.selected.has(t)) this.selected.delete(t);
          else this.selected.add(t);
          this.renderTabbar();
          return;
        }
        if (this.selected.size) {
          this.selected.clear();
          this.renderTabbar();
        }
        void this.activate(t);
      });
      item.addEventListener("auxclick", (e) => {
        if (e.button === 1) this.closeTab(t);
      });
      item.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        void this.showTabMenu(t, e.clientX, e.clientY);
      });
      item.addEventListener("pointerdown", (e) => {
        if (e.button === 0 && !e.ctrlKey && !e.metaKey && !(e.target as Element).closest(".tab-close")) this.startTabDrag(t, item, e);
      });
      return item;
    });

    this.tabbar.replaceChildren(
      button("←", "Back — Alt+←", () => void this.back(), !tab?.history.canBack),
      forward,
      button("⑂", "History tree — Ctrl+H", () => this.showHistory(), !tab),
      el("div", { className: "tabs" }, ...items),
      Object.assign(button("+", "Open — recent documents or a file (Ctrl+O)", () => this.showOpenMenu()), { className: "bar-button open-button" }),
      button("⎙", "Print — Ctrl+P", () => this.print(), !tab?.view?.printPages),
      Object.assign(
        this.zoomButton(tab),
        { className: `bar-button zoom-button${tab && tab.scale !== this.presetZoom(tab) ? " on" : ""}` },
      ),
      // One button switches between the continuous text and the pages as printed.
      Object.assign(
        button(
          "▤",
          tab?.pageMode ? "Pages as printed — click for the continuous view (Ctrl+Shift+P)" : "Continuous view — click for the pages as printed (Ctrl+Shift+P)",
          () => this.togglePageView(),
          !tab?.view?.printPages,
        ),
        { className: `bar-button page-toggle${tab?.pageMode ? " on" : ""}` },
      ),
      Object.assign(button("▥", "View — documents side by side, pages as printed", () => this.showViewMenu()), {
        className: `bar-button view-button${split || tab?.pageMode ? " on" : ""}`,
      }),
      openWith,
      button("☰", "Table of contents — Ctrl+B", () => this.toggleToc()),
      button("⚙", "Settings — Ctrl+,", () => this.openSettings()),
      button("?", "Help and release notes — F1", () => this.help()),
    );
    this.tabbar.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    // The keyboard stays on the tabs after Enter or Delete there.
    if (this.tabFocusIndex !== null) {
      const all = this.tabbar.querySelectorAll<HTMLElement>(".tab");
      all[Math.min(this.tabFocusIndex, all.length - 1)]?.focus();
      this.tabFocusIndex = null;
    }
  }

  /** Index of the tab to focus after the tab bar is drawn again (keyboard on the tabs), or null. */
  private tabFocusIndex: number | null = null;

  private toggleToc(): void {
    this.toc.visible = !this.toc.visible;
    if (this.active) this.afterShow(this.active);
    this.scheduleSave();
  }

  private openSettings(section?: "plugins" | "links"): void {
    showSettings(
      this.config,
      (config) => void this.updateConfig(config),
      () => void this.checkUpdates(true),
      () => this.pluginsChanged(),
      section,
      backend.browsers,
    );
  }

  private showWelcome(): void {
    this.panes = [];
    void backend.setWindowTitle("Markdownz");
    this.toc.build([]);
    // On a start without tabs nothing else has drawn the toolbar yet.
    this.renderTabbar();
    if (!this.welcome) {
      const open = el("button", { className: "primary", textContent: "Open document…" });
      open.addEventListener("click", () => void this.openDialog());
      this.welcome = el(
        "section",
        { className: "welcome" },
        el("h1", { textContent: "Markdownz" }),
        el("p", { textContent: "Open a document (Markdown, PDF, pictures, code, CSV, …), or drop it here." }),
        open,
        el("div", { className: "welcome-recent" }),
        el("p", { className: "mdz-hint", textContent: "Ctrl+O open · F1 help and release notes · Esc close" }),
      );
      this.docs.append(this.welcome);
    }
    this.renderRecentList();
  }

  /** Recent documents on the landing page; deleted ones stay listed, struck through. */
  private renderRecentList(): void {
    const box = this.welcome?.querySelector(".welcome-recent");
    if (!box) return;
    const now = Date.now();
    const items = this.session.recent.map((r) => {
      const item = el(
        "button",
        { className: `recent-item${r.missing ? " deleted" : ""}`, title: r.missing ? `Deleted: ${r.path}` : r.path },
        el("span", { className: "recent-title", textContent: r.title || basename(r.path) }),
        el("span", { className: "recent-when", textContent: r.missing ? "deleted" : relativeTime(r.opened, now) }),
        el("small", { className: "recent-path", textContent: r.path }),
      );
      item.addEventListener("click", () => void this.openRecent(r, visibleKeys(box as HTMLElement)));
      const folder = el("button", { className: "recent-folder", title: "Show in folder" }, folderIcon());
      folder.setAttribute("aria-label", "Show in folder");
      folder.addEventListener("click", () => void this.showInFolder(r.path));
      const row = el("div", { className: "recent-row" }, item, folder);
      row.dataset.key = r.path;
      return row;
    });
    box.replaceChildren(...(items.length ? [el("h2", { textContent: "Recent" }), ...items] : []));
  }

  private hideWelcome(): void {
    this.welcome?.remove();
    this.welcome = null;
  }

  private bindEvents(): void {
    window.addEventListener("keydown", (e) => this.onKey(e), true);
    window.addEventListener("click", (e) => (this.lastClick = { x: e.clientX, y: e.clientY, time: Date.now() }), true);
    // Mouse back/forward buttons.
    window.addEventListener("mouseup", (e) => {
      if (e.button === 3) void this.back();
      if (e.button === 4) void this.forward();
    });
    this.docs.addEventListener(
      "wheel",
      (e) => {
        if (!e.ctrlKey) return;
        e.preventDefault();
        this.applyZoom((this.active?.scale ?? 1) * Math.exp(-e.deltaY * 0.002), false);
      },
      { passive: false },
    );
    if (import.meta.env.PROD) window.addEventListener("contextmenu", (e) => e.preventDefault());

    backend.onOpenFiles((paths) => void this.openFiles(paths));
    App.restoreFocusRing();
    backend.onDropFiles((paths) => void this.openFiles(paths));
    backend.onDocChanged((path) => this.onDocChanged(path));
    backend.onCloseRequested(() => this.saveSession());
    // The width ruler of a Markdown view was dragged.
    window.addEventListener("mdz-widths", (e) => {
      this.config = { ...this.config, widths: { ...(e as CustomEvent<{ text: number; objects: number }>).detail } };
      void this.persistConfig();
    });
  }

  /** The keyboard focus ring as chosen last time (F7). */
  private static restoreFocusRing(): void {
    try {
      if (localStorage.getItem("mdz.focusRing") === "off") document.documentElement.classList.add("mdz-focus-off");
    } catch {
      /* shown */
    }
  }

  private onKey(e: KeyboardEvent): void {
    const layer = topLayer();
    if (e.key === "Escape") {
      e.preventDefault();
      if (layer) layer.close();
      else void this.quit();
      return;
    }
    if (layer?.onKey?.(e)) {
      e.preventDefault();
      return;
    }

    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    let handled = true;
    if (mod && !e.altKey) {
      if (key === "+" || key === "=" || e.code === "NumpadAdd") this.applyZoom((this.active?.scale ?? 1) * 1.1);
      else if (key === "-" || e.code === "NumpadSubtract") this.applyZoom((this.active?.scale ?? 1) / 1.1);
      else if (key === "0" || e.code === "Numpad0") this.resetZoom();
      else if (key === "t" && e.shiftKey) this.reopenClosed();
      else if (key === "o" && e.shiftKey) void this.showOpenWithMenu();
      else if (key === "o" || key === "t") void this.openDialog();
      else if (key === "w") this.closeTab(this.active);
      else if (key === "tab") this.cycle(e.shiftKey ? -1 : 1);
      else if (key === "pagedown") this.cycle(1);
      else if (key === "pageup") this.cycle(-1);
      else if (/^Digit[1-9]$/.test(e.code)) {
        const n = Number(e.code.slice(5));
        const tab = n === 9 ? this.tabs[this.tabs.length - 1] : this.tabs[n - 1];
        if (tab) void this.activate(tab);
      } else if (key === "f") this.finder.open();
      else if (key === "g") this.finder.step(e.shiftKey ? -1 : 1);
      else if (key === "b") this.toggleToc();
      else if (key === "h") this.showHistory();
      else if (key === ",") this.openSettings();
      else if (key === "p" && e.shiftKey) this.togglePageView();
      else if (key === "p") this.print();
      else if (e.code === "Backslash" || key === "\\") this.setPaneCount(this.panes.length > 1 ? 1 : 2);
      else if (key === "r") this.reload();
      else if (key === "z" && !e.shiftKey) void this.undoMarkEdit();
      else if (key === "[") void this.back();
      else if (key === "]") void this.forward();
      else handled = false;
    } else if (mod && e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      this.focusPane(e.key === "ArrowLeft" ? -1 : 1);
    } else if (e.altKey && !mod) {
      if (e.key === "ArrowLeft") void this.back();
      else if (e.key === "ArrowRight") void this.forward();
      else handled = false;
    } else if (e.key === "Tab" && !e.altKey && !layer) {
      handled = this.keyboardTab(e.shiftKey);
    } else if (e.key === "Backspace" && !e.shiftKey && !layer && !isTyping(e.target)) {
      void this.back();
    } else if (e.key === "F7") this.toggleFocusRing();
    else if (e.key === "F1") this.help();
    else if (e.key === "F3") this.finder.step(e.shiftKey ? -1 : 1);
    else if (e.key === "F5") this.reload();
    else handled = false;

    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  }
}

let toastTimer: number | undefined;

/** Parts of the window the keyboard moves between. */
type FocusZone = "none" | "bar" | "doc" | "service" | "other";

/** Controls inside a part of the window that Tab stops at, in document order. */
function reachable(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, summary, [tabindex]')].filter(
    (x) => x.tabIndex >= 0 && !(x as HTMLButtonElement).disabled && x.offsetParent !== null,
  );
}

/** Keys typed into a text field (the find bar) are not shortcuts. */
function isTyping(target: EventTarget | null): boolean {
  const e = target as HTMLElement | null;
  return !!e && (e.isContentEditable || e.tagName === "INPUT" || e.tagName === "TEXTAREA" || e.tagName === "SELECT");
}

/** Short message; "warning" shows it in the middle of the window in a colour that cannot be missed. */
export function toast(message: string, kind: "info" | "warning" = "info"): void {
  const box = document.getElementById("toast")!;
  box.textContent = message;
  box.classList.toggle("warning", kind === "warning");
  box.hidden = false;
  clearTimeout(toastTimer);
  // Long messages stay long enough to be read.
  toastTimer = window.setTimeout(() => (box.hidden = true), Math.max(2500, message.length * 60));
}
