/** 解析 Git 传输步骤与对象/文件计数，保留批量任务的 Skill 名称前缀。 */
export function parseGitProgress(detail: string | null | undefined) {
  const match = /^(?:(.*) · )?(Receiving objects|Writing files|Resolving deltas) \((\d+)\/(\d+)\)$/.exec(detail ?? "");
  return match === null ? null : {
    prefix: match[1], step: match[2], current: match[3], total: match[4],
  };
}
