import { expect, test } from "nsh/test";
import { SourcesNative } from "skills-manager-nsh-native";
import { parseLeaderboardHtml, parseSearchResponse } from "./market";

test("parses leaderboard and search responses and rejects malformed payloads", () => {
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
  expect(skills[0].lineage.sourceKey).toBe("github:owner/repo/demo");
  expect(skills[1].id).toBe("well_known:example.com/site");
  expect(skills[1].name).toBe("site");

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

  expect(() => parseLeaderboardHtml("<html></html>")).toThrow();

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
  expect(() => parseSearchResponse(JSON.stringify([
    { source: "owner/repo/extra", skillId: "demo" },
  ]))).toThrow();
});

test("builds canonical marketplace sources", () => {
  const [github, website] = SourcesNative.marketplaceSources([
    { source: "Owner/Repo.git", skillId: "nested/skill" },
    { source: "WWW.Example.COM", skillId: "ui" },
  ]);
  expect(github.sourceKey).toBe("github:owner/repo/nested/skill");
  expect(github.repository).toBe("owner/repo");
  expect(github.url).toBe("https://github.com/owner/repo.git");

  expect(github.marketplaceSkillId).toBe("nested/skill");
  expect(github.subpath).toBeUndefined();
  expect(github.gitRef).toBeUndefined();
  expect(website.sourceType).toBe("well_known");
  expect(website.sourceKey).toBe("well_known:www.example.com/ui");
  expect(website.url).toBe("https://skills.sh/site/www.example.com/ui");

});
