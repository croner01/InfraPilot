import { describe, expect, it } from "vitest";
import type { SkillPackageInfo } from "./api.js";
import {
  BADGE_LABEL,
  collectionLabel,
  groupInstalledSkills,
  marketBadge,
  parseSkillSource,
} from "./skill-market.js";

function skill(name: string, source?: string): SkillPackageInfo {
  return {
    name,
    description: "",
    enabled: true,
    references: [],
    scripts: [],
    assets: [],
    source,
  };
}

describe("parseSkillSource", () => {
  it("splits a github source into repo and in-repo path", () => {
    expect(parseSkillSource("github:anthropics/skills:skills/docx")).toEqual({
      kind: "github",
      repo: "anthropics/skills",
      path: "skills/docx",
    });
  });

  it("treats missing or unknown sources as local", () => {
    expect(parseSkillSource(undefined)).toEqual({ kind: "local" });
    expect(parseSkillSource("")).toEqual({ kind: "local" });
    expect(parseSkillSource("zip:upload")).toEqual({ kind: "local" });
  });

  it("does not mistake a repo without owner for a collection", () => {
    expect(parseSkillSource("github:skills:skills/docx")).toEqual({ kind: "local" });
  });
});

describe("collectionLabel", () => {
  it("names the collection after the github repo", () => {
    expect(collectionLabel({ name: "docx", source: "github:anthropics/skills:skills/docx" })).toBe("anthropics/skills");
  });

  it("labels builtin and local skills separately", () => {
    expect(collectionLabel({ name: "sre-systematic-debugging" })).toBe("内置技能");
    expect(collectionLabel({ name: "ceph-rbd-108" })).toBe("本地安装");
  });
});

describe("groupInstalledSkills", () => {
  it("groups by collection with github first and builtin last", () => {
    const groups = groupInstalledSkills([
      skill("sre-systematic-debugging"),
      skill("docx", "github:anthropics/skills:skills/docx"),
      skill("pdf", "github:anthropics/skills:skills/pdf"),
      skill("ceph-rbd-108"),
      skill("playwright", "github:openai/skills:skills/.curated/playwright"),
    ]);

    expect(groups.map((g) => g.title)).toEqual(["anthropics/skills", "openai/skills", "本地安装", "内置技能"]);
    expect(groups[0].skills.map((s) => s.name)).toEqual(["docx", "pdf"]);
    expect(groups[1].skills.map((s) => s.name)).toEqual(["playwright"]);
  });

  it("returns no groups for an empty list", () => {
    expect(groupInstalledSkills([])).toEqual([]);
  });
});

describe("marketBadge", () => {
  it("only trusts the registry, not the curated catalogue", () => {
    expect(marketBadge({ installed: true, enabled: true })).toBe("installed");
    expect(marketBadge({ installed: false })).toBe("available");
  });

  it("flags an installed but disabled skill", () => {
    expect(marketBadge({ installed: true, enabled: false })).toBe("disabled");
    expect(BADGE_LABEL.disabled).toBe("已安装·已禁用");
  });
});
