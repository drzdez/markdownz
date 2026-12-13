import type { HistoryNode, HistoryTree } from "../history";
import { basename } from "../paths";
import { FORMATS, isFormatEnabled } from "../formats/registry";
import { APP_VERSION, RELEASES, type Release } from "../releaseNotes";
import { PLUGINS, isEnabled } from "../render/renderer";
import type { Browser } from "../backend";
import { type Config, DOUBLE_TAB_MS, DOUBLE_TAB_RANGE, doubleTabMs, type ThemeSetting } from "../state";
import { installedPlugins } from "../plugins/manager";
import { el, openModal } from "./overlay";
import { pluginSettings } from "./pluginSettings";

const nodeLabel = (n: HistoryNode) => (n.title || basename(n.path)) + (n.hash ? ` › #${n.hash}` : "");

/** Chooser shown when going forward from a node with several branches. */
export function pickForward(options: HistoryNode[], onPick: (node: HistoryNode) => void): void {
  const list = el("div", { className: "mdz-list" });
  const layer = openModal("Go forward to…", list, {
    onKey(e, close) {
      const n = Number(e.key);
      if (n >= 1 && n <= options.length) {
        close();
        onPick(options[n - 1]);
        return true;
      }
      if (e.key === "ArrowRight" && e.altKey) {
        (document.activeElement as HTMLElement | null)?.click();
        return true;
      }
      return false;
    },
  });
  options.forEach((node, i) => {
    const button = el(
      "button",
      { className: "mdz-list-item", title: node.path },
      el("kbd", { textContent: String(i + 1) }),
      el("span", { textContent: nodeLabel(node) }),
      el("small", { textContent: i === 0 ? `${basename(node.path)} · last visited` : basename(node.path) }),
    );
    button.dataset.nav = "";
    button.addEventListener("click", () => {
      layer.close();
      onPick(node);
    });
    list.append(button);
  });
  list.querySelector<HTMLElement>("[data-nav]")?.focus();
}

/** Whole navigation tree of a tab; click a node to jump there. */
export function showHistoryTree(tree: HistoryTree, onPick: (node: HistoryNode) => void): void {
  const current = tree.current;
  const build = (node: HistoryNode): HTMLLIElement => {
    const button = el("button", { className: "mdz-tree-node", title: node.path, textContent: nodeLabel(node) });
    button.dataset.nav = "";
    if (node.id === current.id) {
      button.classList.add("current");
      button.setAttribute("aria-current", "page");
    }
    button.addEventListener("click", () => {
      layer.close();
      onPick(node);
    });
    const li = el("li", {}, button);
    const children = tree.childrenOf(node);
    if (children.length) li.append(el("ul", {}, ...children.map(build)));
    return li;
  };
  const body = el(
    "div",
    { className: "mdz-tree" },
    el("p", { className: "mdz-hint", textContent: "Every branch you visited is kept. ↑↓ to move, Enter to open." }),
    el("ul", {}, build(tree.root)),
  );
  const layer = openModal("History", body, { className: "wide" });
  body.querySelector<HTMLElement>(".current")?.focus();
}

/** What a click on a web link does: ask with a menu of the browsers, or open the default or a chosen browser right away. */
export function webLinksSetting(current: () => string, change: (choice: string) => void, browsers: () => Promise<Browser[]>): HTMLElement {
  const select = el("select", {});
  const fill = (installed: Browser[]) => {
    const choice = current();
    const options: [string, string][] = [
      ["ask", "Ask each time (default browser, other browsers, copy link)"],
      ["default", "Open in the default browser right away"],
      ...installed.map((b): [string, string] => [b.id, `Open in ${b.name} right away`]),
    ];
    // A browser chosen earlier that is no longer installed stays listed, so the setting is visible.
    if (!options.some(([v]) => v === choice)) options.push([choice, `Open in ${choice} right away (not found)`]);
    select.replaceChildren(...options.map(([value, label]) => el("option", { value, textContent: label, selected: value === choice })));
  };
  fill([]);
  void browsers().then(fill, () => undefined);
  select.addEventListener("change", () => change(select.value));
  return el(
    "fieldset",
    {},
    el("legend", { textContent: "Web links" }),
    el("label", { className: "mdz-field" }, el("span", { textContent: "Click on a web link" }), select),
    el("p", { className: "mdz-hint", textContent: "E-mail links (mailto:) always open in the mail program." }),
  );
}

/** Settings of the double Tab: the longest gap, and a field to try it in. */
export function doubleTabSetting(current: () => number, change: (ms: number) => void): HTMLElement {
  const [min, max] = DOUBLE_TAB_RANGE;
  const input = el("input", { type: "number", min: String(min), max: String(max), step: "10", value: String(current()) });
  input.addEventListener("change", () => {
    const ms = Number(input.value);
    if (ms >= min && ms <= max) change(Math.round(ms));
    else input.value = String(current());
  });
  const result = el("span", { className: "mdz-tab-test-result", textContent: "Press Tab twice here" });
  const pad = el("div", { className: "mdz-tab-test", tabIndex: 0, title: "Click here, then press Tab twice quickly" }, result);
  let last = 0;
  pad.addEventListener("keydown", (e) => {
    if (e.key !== "Tab") return;
    e.preventDefault();
    e.stopPropagation();
    const now = performance.now();
    const gap = Math.round(now - last);
    if (last && gap <= current()) {
      result.textContent = `Double Tab (${gap} ms ≤ ${current()} ms)`;
      pad.dataset.result = "double";
      last = 0;
    } else {
      result.textContent = last && gap < 3000 ? `Two single Tabs (${gap} ms > ${current()} ms); press again` : "One Tab; press it again quickly";
      pad.dataset.result = "single";
      last = now;
    }
  });
  pad.addEventListener("blur", () => {
    last = 0;
    delete pad.dataset.result;
    result.textContent = "Press Tab twice here";
  });
  return el(
    "fieldset",
    {},
    el("legend", { textContent: "Keyboard" }),
    el("label", { className: "mdz-field" }, el("span", { textContent: "Double Tab: longest gap in ms" }), input),
    pad,
    el("p", { className: "mdz-hint", textContent: `Two Tab presses within this time jump to the next part of the window (document → menus → service marks). Default ${DOUBLE_TAB_MS} ms.` }),
  );
}

export function showSettings(config: Config, onChange: (config: Config) => void, checkNow: () => void, pluginsChanged: () => void, section?: "plugins" | "links", browsers: () => Promise<Browser[]> = async () => []): void {
  const themes: [ThemeSetting, string][] = [
    ["auto", "Follow system"],
    ["light", "Light"],
    ["dark", "Dark"],
  ];
  const themeGroup = el("fieldset", {}, el("legend", { textContent: "Appearance" }));
  for (const [value, label] of themes) {
    const input = el("input", { type: "radio", name: "theme", value, checked: config.theme === value });
    input.dataset.nav = "";
    input.addEventListener("change", () => {
      config = { ...config, theme: value };
      onChange(config);
    });
    themeGroup.append(el("label", {}, input, ` ${label}`));
  }
  const wide = el("input", { type: "checkbox", checked: config.wideObjects !== false });
  wide.dataset.nav = "";
  wide.addEventListener("change", () => {
    config = { ...config, wideObjects: wide.checked };
    onChange(config);
  });
  const ruler = el("input", { type: "checkbox", checked: config.ruler !== false });
  ruler.dataset.nav = "";
  ruler.addEventListener("change", () => {
    config = { ...config, ruler: ruler.checked };
    onChange(config);
  });
  themeGroup.append(
    el(
      "label",
      { title: "Text stays in a readable column; wider objects get just the room they need so they do not scroll, up to the object width on the ruler" },
      wide,
      " Wide tables, code, diagrams and images may extend beyond the text",
    ),
    el("label", { title: "Drag the stops to set the text width and the widest object; double-click resets" }, ruler, " Width ruler above Markdown documents"),
  );

  const option = (name: string, description: string, checked: boolean, change: (on: boolean) => void) => {
    const input = el("input", { type: "checkbox", checked });
    input.dataset.nav = "";
    input.addEventListener("change", () => change(input.checked));
    return el("label", { className: "mdz-plugin" }, input, el("span", { textContent: name }), el("small", { textContent: description }));
  };

  const formatGroup = el("fieldset", {}, el("legend", { textContent: "Document formats" }));
  const installed = new Set(installedPlugins().map((p) => p.id));
  for (const format of FORMATS.filter((f) => !installed.has(f.id))) {
    formatGroup.append(
      option(format.name, format.description, isFormatEnabled(format, config), (on) => {
        config = { ...config, formats: { ...config.formats, [format.id]: on } };
        onChange(config);
      }),
    );
  }

  const pluginGroup = el("fieldset", {}, el("legend", { textContent: "Markdown extensions" }));
  for (const plugin of PLUGINS) {
    pluginGroup.append(
      option(plugin.name, plugin.description, isEnabled(plugin, config.plugins), (on) => {
        config = { ...config, plugins: { ...config.plugins, [plugin.id]: on } };
        onChange(config);
      }),
    );
  }
  // Zoom a newly opened document starts with; the % button and Ctrl+0 go back to it.
  const zoomInput = (value: number | undefined, change: (zoom: number) => void) => {
    const input = el("input", { type: "number", min: "30", max: "400", step: "5", value: String(Math.round((value ?? 1) * 100)) });
    input.addEventListener("change", () => {
      const percent = Number(input.value);
      if (percent >= 30 && percent <= 400) change(percent / 100);
    });
    return input;
  };
  const zoomGroup = el(
    "fieldset",
    {},
    el("legend", { textContent: "Zoom of a newly opened document" }),
    el("label", { className: "mdz-field" }, el("span", { textContent: "Continuous view %" }), zoomInput(config.zoomContinuous, (z) => onChange((config = { ...config, zoomContinuous: z })))),
    el("label", { className: "mdz-field" }, el("span", { textContent: "Pages as printed %" }), zoomInput(config.zoomPages, (z) => onChange((config = { ...config, zoomPages: z })))),
    el("p", { className: "mdz-hint", textContent: "Click on the % in the toolbar to return to it, double click for 100 %." }),
  );
  const keyboardGroup = doubleTabSetting(
    () => doubleTabMs(config),
    (ms) => onChange((config = { ...config, doubleTabMs: ms })),
  );
  const linksGroup = webLinksSetting(
    () => config.webLinks ?? "ask",
    (choice) => onChange((config = { ...config, webLinks: choice })),
    browsers,
  );
  const daily = el("input", { type: "checkbox", checked: config.checkUpdates });
  daily.dataset.nav = "";
  daily.addEventListener("change", () => {
    config = { ...config, checkUpdates: daily.checked };
    onChange(config);
  });
  const now = el("button", { className: "mdz-settings-button", textContent: "Check now" });
  const updateGroup = el(
    "fieldset",
    {},
    el("legend", { textContent: "Updates" }),
    el("label", {}, daily, " Check for a new version once a day"),
    now,
  );
  const pluginsGroup = pluginSettings({
    config: () => config,
    enable: (id, on) => {
      config = { ...config, formats: { ...config.formats, [id]: on } };
      onChange(config);
    },
    changed: pluginsChanged,
  });
  const layer = openModal("Settings", el("div", { className: "mdz-settings" }, themeGroup, zoomGroup, linksGroup, keyboardGroup, formatGroup, pluginsGroup, pluginGroup, updateGroup));
  if (section === "plugins") pluginsGroup.scrollIntoView({ block: "start" });
  if (section === "links") linksGroup.scrollIntoView({ block: "start" });
  now.addEventListener("click", () => {
    layer.close();
    checkNow();
  });
}

const SHORTCUTS: [string, string][] = [
  ["Esc", "Close dialog / find bar, otherwise close the window"],
  ["Ctrl+O", "Open file(s)"],
  ["Ctrl+W · middle click", "Close tab"],
  ["Ctrl+Shift+T", "Reopen closed tab"],
  ["Ctrl+Tab · Ctrl+Shift+Tab", "Next / previous tab"],
  ["Right click on tab", "Copy file or its path, close others / to the right / to the left / all"],
  ["Drag a tab", "Reorder tabs"],
  ["Ctrl+1…9", "Go to tab"],
  ["Alt+← · Backspace · mouse back", "Back (also after a link to a place in the same document)"],
  ["Alt+→ · mouse forward", "Forward (asks when there are several branches)"],
  ["Ctrl+H", "History tree of the tab"],
  ["Ctrl+click link", "Open linked document in a new tab"],
  ["Ctrl+F · F3 · Shift+F3", "Find · next · previous"],
  ["Ctrl+B", "Toggle table of contents (also the ‹ › mark on its edge; drag the edge for the width; in its header: slider for the detail from main chapters to bullets, ⇤ ⇥ side)"],
  ["Ctrl+wheel · Ctrl+ + / −", "Zoom this document in / out"],
  ["Ctrl+0", "Zoom 100 %; at 100 % already, the preset zoom from Settings"],
  ["Click / double click the % button", "Preset zoom from Settings / 100 %"],
  ["F5 · Ctrl+R", "Reload document"],
  ["Ctrl+Shift+O", "Open with another application (editor, …)"],
  ["Ctrl+P", "Print: pages per sheet, booklet, two-sided"],
  ["Ctrl+\\ · right click on tab", "Documents side by side (▥ menu: 2, 3, 4)"],
  ["Ctrl+Alt+← / →", "Previous / next document side by side"],
  ["Ctrl+Shift+P · ▤ button", "Pages as printed / continuous (sheets per row in the ▥ menu)"],
  ["Right click on a block or page", "Turn it landscape / portrait, add or copy a marker"],
  ["Ctrl+Z", "Undo the last marker edit (orientation marks)"],
  ["Ctrl+,", "Settings and plugins"],
  ["Click a diagram", "Enlarge; wheel zooms, drag pans"],
  ["Tab · Shift+Tab · Enter", "Move between links and buttons · follow the link"],
  ["Tab · Shift+Tab with nothing chosen", "First link of the document · first menu (+), Shift+Tab again for the tabs"],
  ["Tab twice quickly", "Jump to the next part: document → menus → service marks of the document (page breaks) → document; plain Tab goes round inside the part. The time is set in Settings → Keyboard"],
  ["On a tab: ← → · Enter · Delete", "Move between tabs · show it · close it"],
  ["F7", "Show / hide the ring around the link or button the keyboard is on"],
  ["F1", "This help"],
];

const PROJECT_URL = "https://github.com/drzdez/markdownz";

export type HelpSection = "shortcuts" | "about";

/** Help (F1): keyboard shortcuts, and About with the version and the release notes. */
export function showHelp(openUrl: (url: string) => void, section: HelpSection = "shortcuts"): void {
  const mac = navigator.userAgent.includes("Mac");
  const table = el("table", { className: "mdz-shortcuts" });
  for (const [keys, action] of SHORTCUTS) {
    table.append(el("tr", {}, el("td", {}, el("kbd", { textContent: mac ? keys.replace(/Ctrl/g, "⌘").replace(/Alt/g, "⌥") : keys })), el("td", { textContent: action })));
  }
  const link = (text: string, url: string) => {
    const a = el("a", { href: url, textContent: text });
    a.addEventListener("click", (e) => {
      e.preventDefault();
      openUrl(url);
    });
    return a;
  };
  const about = el(
    "div",
    { className: "mdz-about" },
    el("p", {}, el("strong", { textContent: `Markdownz ${APP_VERSION}` })),
    el("p", { textContent: "Viewer for Markdown, PDF, pictures, code, CSV, diagrams and notebooks, with tabs, history and printing." }),
    el("p", {}, link("Project page", PROJECT_URL), " · ", link("Downloads", `${PROJECT_URL}/releases`), " · MIT License, © 2026 drzdez"),
    el("h3", { textContent: "Release notes" }),
    releaseList(RELEASES),
  );
  const panels: Record<HelpSection, HTMLElement> = { shortcuts: table, about };
  const tabs = el("div", { className: "mdz-help-tabs" });
  tabs.setAttribute("role", "tablist");
  const select = (name: HelpSection) => {
    for (const [key, panel] of Object.entries(panels)) panel.hidden = key !== name;
    for (const b of tabs.children) b.setAttribute("aria-selected", String((b as HTMLElement).dataset.section === name));
  };
  for (const [name, label] of [["shortcuts", "Keyboard shortcuts"], ["about", "About"]] as [HelpSection, string][]) {
    const b = el("button", { textContent: label });
    b.setAttribute("role", "tab");
    b.dataset.section = name;
    b.addEventListener("click", () => select(name));
    tabs.append(b);
  }
  select(section);
  openModal("Help", el("div", {}, tabs, table, about), { className: "wide" });
}

/** Versions with their date and notes, newest first. */
function releaseList(releases: Release[]): HTMLElement {
  const list = el("div", { className: "mdz-releases" });
  for (const r of releases) {
    const date = r.date ? new Date(`${r.date}T12:00`).toLocaleDateString(undefined, { dateStyle: "medium" }) : "";
    list.append(
      el("h4", {}, `${r.version}${r.version === APP_VERSION ? " (this version)" : ""}`, el("span", { className: "mdz-hint", textContent: date })),
      ...r.paragraphs.map((p) => el("p", { textContent: p })),
    );
  }
  return list;
}

/** "What's new" after an install or an update: the notes of the versions not seen yet; for new users also a word about plugins. */
export function showWhatsNew(releases: Release[], openAll: () => void, choosePlugins?: () => void): void {
  const all = el("button", { textContent: "All release notes" });
  const ok = el("button", { className: "primary", textContent: "OK", autofocus: true });
  const pluginsButton = el("button", { className: "mdz-settings-button", textContent: "Choose plugins…" });
  const pluginsNote = choosePlugins
    ? [
        el("h3", { textContent: "Plugins" }),
        el("p", {
          textContent:
            "Markdownz can show more formats with plugins: DXF drawings, 3D models, TIFF pictures, Word and Excel files. They are downloaded only when you choose them, and you can add or remove them at any time in Settings → Plugins.",
        }),
        el("p", {}, pluginsButton),
      ]
    : [];
  const layer = openModal(
    `What's new in Markdownz ${APP_VERSION}`,
    el("div", { className: "mdz-about" }, releaseList(releases), ...pluginsNote, el("div", { className: "mdz-print-buttons" }, all, el("span", { className: "spacer" }), ok)),
    { className: "wide" },
  );
  pluginsButton.addEventListener("click", () => {
    layer.close();
    choosePlugins?.();
  });
  ok.addEventListener("click", () => layer.close());
  all.addEventListener("click", () => {
    layer.close();
    openAll();
  });
}
