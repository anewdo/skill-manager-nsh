import { expect, test } from "nsh/test";
import { safeRelativePath, urlSource } from "./url-source";

test("URL sources match the native qualified Git reference key", () => {
  const source = urlSource("owner/repo", "refs/heads/main", "skills/demo");
  expect(source.source_type).toBe("github");
  expect(source.repository).toBe("owner/repo");
  expect(source.git_ref).toBe("refs/heads/main");
  expect(source.subpath).toBe("skills/demo");
  expect(source.source_key).toBe(
    `github:${JSON.stringify(["owner/repo", "refs/heads/main", "skills/demo"])}`,
  );
  expect(source.marketplace_skill_id).toBeUndefined();
});

test("URL sources keep an empty root distinct in the source key", () => {
  const root = urlSource("owner/repo", "refs/tags/v1.0.0", "");
  expect(root.subpath).toBe("");
  expect(root.source_key).toBe(
    `github:${JSON.stringify(["owner/repo", "refs/tags/v1.0.0", ""])}`,
  );
});

test("URL sources reject unqualified or unsafe Git references", () => {
  for (const reference of [
    "main",
    "refs/remotes/origin/main",
    "refs/heads/",
    "refs/heads/a..b",
    "refs/heads/a@{0}",
    "refs/heads/a.lock",
    "refs/heads/.hidden",
    "refs/heads/bad name",
    "refs/heads/bad:name",
  ]) {
    expect(() => urlSource("owner/repo", reference, "skills/demo")).toThrow();
  }
});

test("relative path validation mirrors the native path rules", () => {
  expect(() => safeRelativePath("skills/one")).not.toThrow();
  for (const path of [
    "",
    "../escape",
    "a/../b",
    "a//b",
    "a\\b",
    "C:/demo",
    "trailing.",
    "trailing ",
    "CON",
    "skills/nul.txt",
    "COM1/skill",
    "a".repeat(513),
    new Array(18).fill("segment").join("/"),
  ]) {
    expect(() => safeRelativePath(path)).toThrow();
  }
});
