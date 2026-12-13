import { describe, expect, it } from "vitest";
import { webLinksSetting } from "./dialogs";

describe("web links setting", () => {
  it("offers asking, the default browser and the installed browsers", async () => {
    let choice = "ask";
    const group = webLinksSetting(() => choice, (c) => (choice = c), async () => [{ id: "C:\Firefox\firefox.exe", name: "Firefox" }]);
    await Promise.resolve();
    await Promise.resolve();
    const select = group.querySelector("select")!;
    expect([...select.options].map((o) => o.value)).toEqual(["ask", "default", "C:\Firefox\firefox.exe"]);
    expect(select.value).toBe("ask");
    select.value = "C:\Firefox\firefox.exe";
    select.dispatchEvent(new Event("change"));
    expect(choice).toBe("C:\Firefox\firefox.exe");
  });

  it("keeps a chosen browser that is no longer installed visible", async () => {
    const group = webLinksSetting(() => "C:\Old\old.exe", () => {}, async () => []);
    await Promise.resolve();
    const select = group.querySelector("select")!;
    expect(select.value).toBe("C:\Old\old.exe");
    expect(select.selectedOptions[0].textContent).toContain("not found");
  });
});
