import { describe, it, expect } from "vitest";
import { adminPage, parseSiblings } from "../src/admin/page";

describe("admin tab bar", () => {
  it("parses Name=URL pairs and drops bad entries", () => {
    expect(parseSiblings("A=https://h.example/, B=https://h.example/b/,bad,C=javascript:x,=https://x")).toEqual([
      { name: "A", url: "https://h.example/" },
      { name: "B", url: "https://h.example/b/" },
    ]);
    expect(parseSiblings(undefined)).toEqual([]);
  });

  it("renders no tabs when none are set", () => {
    expect(adminPage("https://h.example")).not.toContain('class="tabs"');
  });

  it("marks the current page and escapes names", () => {
    const html = adminPage("https://h.example", parseSiblings("Hub=https://h.example/,<Other>=https://h.example/o/"));
    expect(html).toContain('<a href="https://h.example/" class="on">Hub</a>');
    expect(html).toContain('<a href="https://h.example/o/">&lt;Other&gt;</a>');
  });
});
