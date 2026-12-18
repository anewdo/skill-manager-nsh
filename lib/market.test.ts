import { expect, test } from "nsh/test";
import { parseLeaderboardHtml, parseSearchResponse } from "./market";
import { marketplaceSource } from "./source";

test("parses the __NEXT_DATA__ leaderboard payload and dedupes entries", () => {
  const html = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: {
      pageProps: {
        skills: [
          { source: "Owner/Repo", skillId: "demo", name: "Demo", installs: 120 },
          { source: "owner/repo", skillId: "demo", name: "Demo again", installs: 99 },
          { source: "example.com", skill_id: "site", installs: 7 },
        ],
      },
    },
  })}</script>`;
  const skills = parseLeaderboardHtml(html);
  expect(skills.length).toBe(2);
  expect(skills[0].id).toBe("github:owner/repo/demo");
  expect(skills[0].source).toBe("owner/repo");
  expect(skills[0].name).toBe("Demo");
  expect(skills[0].installs).toBe(120);
  expect(skills[0].lineage.source_key).toBe("github:owner/repo/demo");
  expect(skills[1].id).toBe("well_known:example.com/site");
  expect(skills[1].name).toBe("site");
});

test("falls back to embedded and legacy skill payloads", () => {
  const embedded =
    '<script>self.__next_f.push([1,"{\\"source\\":\\"owner/repo\\",\\"skillId\\":\\"one\\",\\"name\\":\\"One\\",\\"installs\\":42}"])</script>';
  const embeddedSkills = parseLeaderboardHtml(embedded);
  expect(embeddedSkills.length).toBe(1);
  expect(embeddedSkills[0].id).toBe("github:owner/repo/one");
  expect(embeddedSkills[0].installs).toBe(42);

  const legacy = '{"source":"example.com","skill_id":"two","name":"Two","installs":5}';
  const legacySkills = parseLeaderboardHtml(legacy);
  expect(legacySkills.length).toBe(1);
  expect(legacySkills[0].id).toBe("well_known:example.com/two");
  expect(legacySkills[0].installs).toBe(5);
});

test("rejects leaderboard pages without a recognizable skill list", () => {
  expect(() => parseLeaderboardHtml("<html></html>")).toThrow();
});

test("parses search responses in both shapes and reports malformed entries", () => {
  const direct = parseSearchResponse(
    JSON.stringify([{ source: "owner/repo", skillId: "demo", name: "Demo", installs: 3 }]),
  );
  expect(direct.length).toBe(1);
  expect(direct[0].name).toBe("Demo");

  const wrapped = parseSearchResponse(
    JSON.stringify({ skills: [{ source: "example.com", id: "demo", installs: 1 }] }),
  );
  expect(wrapped[0].id).toBe("well_known:example.com/demo");
  expect(wrapped[0].name).toBe("demo");

  expect(() => parseSearchResponse("not json")).toThrow();
  expect(() => parseSearchResponse(JSON.stringify({}))).toThrow();
  expect(() => parseSearchResponse(JSON.stringify([{ skillId: "demo" }]))).toThrow();
});

test("builds canonical marketplace sources", () => {
  const github = marketplaceSource("Owner/Repo.git", "nested/skill");
  expect(github.source_key).toBe("github:owner/repo/nested/skill");
  expect(github.repository).toBe("owner/repo");
  expect(github.url).toBe("https://github.com/owner/repo.git");

  const website = marketplaceSource("WWW.Example.COM", "ui");
  expect(website.source_type).toBe("well_known");
  expect(website.source_key).toBe("well_known:www.example.com/ui");
  expect(website.url).toBe("https://skills.sh/site/www.example.com/ui");

  for (const [source, skillId] of [
    ["owner/repo/extra", "skill"],
    ["-owner/repo", "skill"],
    ["owner/repo", "../skill"],
    ["owner/repo", "nested//skill"],
    ["owner/repo", "C:skill"],
    ["bad_domain", "skill"],
    ["example.com.", "skill"],
    ["https://example.com", "skill"],
  ]) {
    expect(() => marketplaceSource(source, skillId)).toThrow();
  }
});
