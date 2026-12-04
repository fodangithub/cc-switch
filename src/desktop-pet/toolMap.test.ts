import { describe, expect, it } from "vitest";
import { classifyTool, formatToolPillLabel, tokenizeToolName } from "./toolMap";

describe("desktop-pet toolMap", () => {
  it("tokenizes camelCase, snake_case, kebab-case, and MCP names", () => {
    expect(tokenizeToolName("WebSearch")).toEqual(["web", "search"]);
    expect(tokenizeToolName("mcp__github__search_code")).toEqual([
      "mcp",
      "github",
      "search",
      "code",
    ]);
    expect(tokenizeToolName("apply-patch")).toEqual(["apply", "patch"]);
  });

  it("maps web tools to web_computer with priority over read_book", () => {
    expect(classifyTool("WebSearch")).toBe("web_computer");
    expect(classifyTool("WebFetch")).toBe("web_computer");
    expect(classifyTool("web_search")).toBe("web_computer");
    expect(classifyTool("mcp__brave__brave_web_search")).toBe("web_computer");
    expect(classifyTool("mcp__brave__search")).toBe("web_computer");
    expect(classifyTool("playwright_navigate")).toBe("web_computer");
  });

  it("maps search and file reading tools to read_book", () => {
    expect(classifyTool("Grep")).toBe("read_book");
    expect(classifyTool("rg")).toBe("read_book");
    expect(classifyTool("Read")).toBe("read_book");
    expect(classifyTool("Glob")).toBe("read_book");
    expect(classifyTool("grep_search")).toBe("read_book");
    expect(classifyTool("read_file")).toBe("read_book");
    expect(classifyTool("find_by_name")).toBe("read_book");
  });

  it("maps shell and execution tools to terminal_hack", () => {
    expect(classifyTool("Bash")).toBe("terminal_hack");
    expect(classifyTool("run_command")).toBe("terminal_hack");
    expect(classifyTool("exec_command")).toBe("terminal_hack");
    expect(classifyTool("powershell")).toBe("terminal_hack");
    expect(classifyTool("git_diff")).toBe("terminal_hack");
  });

  it("maps code editing tools to craft_edit", () => {
    expect(classifyTool("Edit")).toBe("craft_edit");
    expect(classifyTool("Write")).toBe("craft_edit");
    expect(classifyTool("apply_patch")).toBe("craft_edit");
    expect(classifyTool("multi_edit")).toBe("craft_edit");
    expect(classifyTool("str_replace_editor")).toBe("craft_edit");
    expect(classifyTool("write_file")).toBe("craft_edit");
    expect(classifyTool("edit_file")).toBe("craft_edit");
  });

  it("maps agent orchestration and generic MCP tools to summon_subagent", () => {
    expect(classifyTool("Agent")).toBe("summon_subagent");
    expect(classifyTool("delegate_task")).toBe("summon_subagent");
    expect(classifyTool("invoke_subagent")).toBe("summon_subagent");
    expect(classifyTool("mcp__linear__custom_sync")).toBe("summon_subagent");
    expect(classifyTool("mcp_t3-code_delegate_task")).toBe("summon_subagent");
  });

  it("formats long MCP tool labels concisely", () => {
    expect(formatToolPillLabel("Grep")).toBe("Grep");
    expect(
      formatToolPillLabel("mcp__super_long_server__very_long_custom_tool_name", 24)
        .length,
    ).toBeLessThanOrEqual(24);
  });
});
