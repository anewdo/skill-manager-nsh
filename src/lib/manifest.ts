import { appError } from "./errors";
import type { SkillMetadata } from "./types";

const MAX_DESCRIPTION_CHARS = 1024;

/** Parses the YAML frontmatter of a SKILL.md document. */
export function parseSkillManifest(content: string, label: string): SkillMetadata {
  const yaml = frontmatter(content);
  if (yaml === null) {
    throw appError("INVALID_SKILL", `${label} has no complete YAML frontmatter`);
  }
  const fields = parseFrontmatterFields(yaml, label);
  const name = (fields.get("name") ?? "").trim();
  const description = (fields.get("description") ?? "").trim();
  validateSkillName(name);
  if (description.length === 0) {
    throw appError("INVALID_SKILL", "SKILL.md description is required");
  }
  if ([...description].length > MAX_DESCRIPTION_CHARS) {
    throw appError("INVALID_SKILL", "SKILL.md description exceeds 1024 characters");
  }
  return { name, description };
}

function frontmatter(content: string): string | null {
  const firstBreak = content.indexOf("\n");
  const firstLine = firstBreak === -1 ? content : content.slice(0, firstBreak);
  if (firstLine.trimEnd() !== "---") {
    return null;
  }
  if (firstBreak === -1) {
    return null;
  }
  const remainder = content.slice(firstBreak + 1);
  let offset = 0;
  while (offset < remainder.length) {
    const nextBreak = remainder.indexOf("\n", offset);
    const lineEnd = nextBreak === -1 ? remainder.length : nextBreak + 1;
    const line = remainder.slice(offset, lineEnd);
    const trimmed = line.trimEnd();
    if (trimmed === "") {
      offset = lineEnd;
      continue;
    }
    if (trimmed === "---") {
      return remainder.slice(0, offset);
    }
    offset = lineEnd;
  }
  if (remainder.slice(offset).trimEnd() === "---") {
    return remainder.slice(0, offset);
  }
  return null;
}

function parseFrontmatterFields(yaml: string, label: string): Map<string, string> {
  const lines = yaml.split(/\r?\n/);
  const fields = new Map<string, string>();
  let index = 0;
  while (index < lines.length) {
    const raw = lines[index];
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      index += 1;
      continue;
    }
    if (/^[ \t]/.test(raw)) {
      throw appError("INVALID_SKILL", `${label} has invalid YAML frontmatter: unexpected indentation`);
    }
    const match = /^([A-Za-z0-9_-]+)[ \t]*:(?:[ \t]*(.*))?$/.exec(raw);
    if (match === null) {
      throw appError("INVALID_SKILL", `${label} has invalid YAML frontmatter: expected a mapping`);
    }
    const key = match[1];
    const rest = match[2] ?? "";
    index += 1;
    if (key !== "name" && key !== "description") {
      while (index < lines.length) {
        const line = lines[index];
        if (line.trim() === "" || /^[ \t]/.test(line)) {
          index += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (rest.startsWith("|") || rest.startsWith(">")) {
      const block = readBlockScalar(lines, index, rest, label);
      index = block.next;
      if (key === "name" || key === "description") {
        if (fields.has(key)) {
          throw appError("INVALID_SKILL", `${label} has invalid YAML frontmatter: duplicate ${key}`);
        }
        fields.set(key, block.value);
      }
      continue;
    }
    if (key === "name" || key === "description") {
      if (fields.has(key)) {
        throw appError("INVALID_SKILL", `${label} has invalid YAML frontmatter: duplicate ${key}`);
      }
      fields.set(key, parseInlineScalar(rest, label));
    }
  }
  return fields;
}

function readBlockScalar(
  lines: string[],
  start: number,
  header: string,
  label: string,
): { value: string; next: number } {
  const folded = header.startsWith(">");
  const chomp = header.includes("-") ? "strip" : header.includes("+") ? "keep" : "clip";
  let index = start;
  const collected: string[] = [];
  let indent: number | null = null;
  while (index < lines.length) {
    const line = lines[index];
    if (line.trim() === "") {
      collected.push("");
      index += 1;
      continue;
    }
    const leading = /^[ \t]*/.exec(line)![0].length;
    if (leading === 0) {
      break;
    }
    if (indent === null) {
      indent = leading;
    }
    collected.push(line.slice(Math.min(indent, leading)));
    index += 1;
  }
  if (indent === null) {
    throw appError("INVALID_SKILL", `${label} has invalid YAML frontmatter: empty block scalar`);
  }
  while (collected.length > 0 && collected[collected.length - 1] === "") {
    collected.pop();
  }
  let value: string;
  if (folded) {
    value = "";
    for (let i = 0; i < collected.length; i += 1) {
      const line = collected[i];
      if (i === 0) {
        value = line;
      } else if (line === "") {
        value += "\n";
      } else if (collected[i - 1] === "") {
        value += line;
      } else {
        value += ` ${line}`;
      }
    }
  } else {
    value = collected.join("\n");
  }
  if (chomp === "clip" && value.length > 0) {
    value += "\n";
  } else if (chomp === "keep") {
    value += "\n";
  }
  return { value, next: index };
}

function parseInlineScalar(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"')) {
    return parseDoubleQuoted(trimmed, label);
  }
  if (trimmed.startsWith("'")) {
    return parseSingleQuoted(trimmed, label);
  }
  const comment = trimmed.search(/[ \t]#/);
  return (comment === -1 ? trimmed : trimmed.slice(0, comment)).trim();
}

function parseDoubleQuoted(value: string, label: string): string {
  let result = "";
  let index = 1;
  while (index < value.length) {
    const character = value[index];
    if (character === '"') {
      const rest = value.slice(index + 1).trim();
      if (rest !== "" && !rest.startsWith("#")) {
        throw appError("INVALID_SKILL", `${label} has invalid YAML frontmatter: trailing text`);
      }
      return result;
    }
    if (character === "\\") {
      index += 1;
      if (index >= value.length) {
        break;
      }
      const escaped = value[index];
      const escapes: Record<string, string> = {
        '"': '"',
        "\\": "\\",
        "/": "/",
        n: "\n",
        r: "\r",
        t: "\t",
        b: "\b",
        f: "\f",
        "0": "\0",
      };
      if (escaped in escapes) {
        result += escapes[escaped];
        index += 1;
        continue;
      }
      if (escaped === "u") {
        const hex = value.slice(index + 1, index + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          throw appError("INVALID_SKILL", `${label} has invalid YAML frontmatter: bad escape`);
        }
        result += String.fromCharCode(Number.parseInt(hex, 16));
        index += 5;
        continue;
      }
      throw appError("INVALID_SKILL", `${label} has invalid YAML frontmatter: bad escape`);
    }
    result += character;
    index += 1;
  }
  throw appError("INVALID_SKILL", `${label} has invalid YAML frontmatter: unclosed quote`);
}

function parseSingleQuoted(value: string, label: string): string {
  let result = "";
  let index = 1;
  while (index < value.length) {
    const character = value[index];
    if (character === "'") {
      if (value[index + 1] === "'") {
        result += "'";
        index += 2;
        continue;
      }
      const rest = value.slice(index + 1).trim();
      if (rest !== "" && !rest.startsWith("#")) {
        throw appError("INVALID_SKILL", `${label} has invalid YAML frontmatter: trailing text`);
      }
      return result;
    }
    result += character;
    index += 1;
  }
  throw appError("INVALID_SKILL", `${label} has invalid YAML frontmatter: unclosed quote`);
}

function validateSkillName(name: string): void {
  const length = [...name].length;
  const valid =
    length >= 1 &&
    length <= 64 &&
    /^[a-z0-9-]+$/.test(name) &&
    /^[a-z0-9]/.test(name) &&
    /[a-z0-9]$/.test(name) &&
    !name.includes("--");
  if (!valid) {
    throw appError(
      "INVALID_SKILL",
      "SKILL.md name must be 1-64 lowercase alphanumeric characters or single hyphens",
    );
  }
}
