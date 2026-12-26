import { appError } from "./errors";
import type { SkillSource } from "./types";

/** Builds the canonical source of a skills.sh marketplace entry. */
export function marketplaceSource(source: string, skillId: string): SkillSource {
  const trimmedSource = source.trim();
  const normalizedSkillId = normalizeSkillId(skillId);
  if (trimmedSource.includes("/")) {
    return githubSource(trimmedSource, normalizedSkillId);
  }
  return wellKnownSource(trimmedSource, normalizedSkillId);
}

function githubSource(source: string, skillId: string): SkillSource {
  const segments = source.split("/");
  if (segments.length !== 2) {
    throw appError("INVALID_INPUT", "GitHub source must use the owner/repository form");
  }
  const [owner, rawRepository] = segments;
  if (!validGithubOwner(owner)) {
    throw appError("INVALID_INPUT", "invalid GitHub repository owner");
  }
  const repositoryName = rawRepository.endsWith(".git")
    ? rawRepository.slice(0, -4)
    : rawRepository;
  const repository = repositoryName.toLowerCase();
  if (!validGithubRepository(repository)) {
    throw appError("INVALID_INPUT", "invalid GitHub repository name");
  }
  const ownerName = owner.toLowerCase();
  const fullName = `${ownerName}/${repository}`;
  return {
    source_type: "github",
    marketplace_skill_id: skillId,
    source_key: `github:${fullName}/${skillId}`,
    repository: fullName,
    url: `https://github.com/${fullName}.git`,
  };
}

function wellKnownSource(domain: string, skillId: string): SkillSource {
  const normalized = domain.toLowerCase();
  if (!validDomain(normalized)) {
    throw appError("INVALID_INPUT", "invalid skills.sh website domain");
  }
  return {
    source_type: "well_known",
    source_key: `well_known:${normalized}/${skillId}`,
    url: `https://skills.sh/site/${normalized}/${skillId}`,
  };
}

function normalizeSkillId(skillId: string): string {
  const trimmed = skillId.trim();
  if (
    trimmed.length === 0 ||
    /[\\:?#]/.test(trimmed) ||
    /[\u0000-\u001f\u007f]/.test(trimmed) ||
    trimmed.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw appError("INVALID_INPUT", "invalid skills.sh skill ID");
  }
  return trimmed;
}

function validGithubOwner(owner: string): boolean {
  return (
    owner.length > 0 &&
    !owner.startsWith("-") &&
    !owner.endsWith("-") &&
    /^[A-Za-z0-9-]+$/.test(owner)
  );
}

function validGithubRepository(repository: string): boolean {
  return (
    repository.length > 0 &&
    repository !== "." &&
    repository !== ".." &&
    /^[A-Za-z0-9._-]+$/.test(repository)
  );
}

function validDomain(domain: string): boolean {
  if (
    domain.length === 0 ||
    domain.length > 253 ||
    domain.startsWith(".") ||
    domain.endsWith(".")
  ) {
    return false;
  }
  return domain.split(".").every((label) => {
    return (
      label.length > 0 &&
      label.length <= 63 &&
      !label.startsWith("-") &&
      !label.endsWith("-") &&
      /^[A-Za-z0-9-]+$/.test(label)
    );
  });
}
