import { expect, test } from "nsh/test";
import { parseSkillManifest } from "./manifest";

test("parses simple, quoted and folded frontmatter", () => {
  const simple = parseSkillManifest(
    "---\nname: demo-skill\ndescription: A short description\n---\n# Body\n",
    "SKILL.md",
  );
  expect(simple.name).toBe("demo-skill");
  expect(simple.description).toBe("A short description");

  const quoted = parseSkillManifest(
    '---\nname: "demo"\ndescription: \'It\'\'s quoted\'\n---\n',
    "SKILL.md",
  );
  expect(quoted.description).toBe("It's quoted");

  const folded = parseSkillManifest(
    "---\nname: demo\ndescription: >-\n  first line\n  second line\n---\n",
    "SKILL.md",
  );
  expect(folded.description).toBe("first line second line");

  const nested = parseSkillManifest(
    "---\nname: demo\ndescription: ok\nmetadata:\n  author: someone\n---\n",
    "SKILL.md",
  );
  expect(nested.description).toBe("ok");
});

test("rejects missing frontmatter and invalid metadata", () => {
  expect(() => parseSkillManifest("# no frontmatter", "SKILL.md")).toThrow();
  expect(() => parseSkillManifest("---\nname: demo\n---\n", "SKILL.md")).toThrow();
  expect(() => parseSkillManifest("---\nname: Bad_Name\ndescription: ok\n---\n", "SKILL.md")).toThrow();
  expect(() => parseSkillManifest("---\nname: demo\n---\n", "SKILL.md")).toThrow();
  expect(() =>
    parseSkillManifest(`---\nname: demo\ndescription: ${"x".repeat(1025)}\n---\n`, "SKILL.md"),
  ).toThrow();
});
