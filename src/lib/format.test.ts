import { expect, test } from "nsh/test";
import { translate } from "../i18n";
import { formatBytes, formatCount, progressPercent, skillBody } from "./format";
import { isCancellable, operationDetail, operationTitle } from "./operation-text";
import type { OperationSnapshot } from "./types";

const t = translate("en");

function snapshot(overrides: Partial<OperationSnapshot> = {}): OperationSnapshot {
  return {
    id: "op",
    kind: "install",
    state: "running",
    cancel_requested: false,
    progress: null,
    result: null,
    error: null,
    created_at: 0,
    updated_at: 0,
    ...overrides,
  };
}

test("formats counts with thousands separators", () => {
  expect(formatCount(0)).toBe("0");
  expect(formatCount(999)).toBe("999");
  expect(formatCount(1234567)).toBe("1,234,567");
  expect(formatCount(-5)).toBe("0");
});

test("formats byte counts with binary units", () => {
  expect(formatBytes(null)).toBe("—");
  expect(formatBytes(0)).toBe("0 B");
  expect(formatBytes(1023)).toBe("1023 B");
  expect(formatBytes(1536)).toBe("1.5 KB");
  expect(formatBytes(12 * 1024)).toBe("12 KB");
  expect(formatBytes(3.5 * 1024 * 1024)).toBe("3.5 MB");
  expect(formatBytes(1024 * 1024 * 1024)).toBe("1.0 GB");
});

test("turns progress into a percentage", () => {
  expect(progressPercent(null)).toBeUndefined();
  expect(progressPercent({ phase: "checking", cancellable: true })).toBeUndefined();
  expect(progressPercent({ phase: "checking", cancellable: true, current: 1, total: 4 })).toBe(25);
  expect(progressPercent({ phase: "checking", cancellable: true, current: 9, total: 4 })).toBe(100);
  expect(progressPercent({ phase: "checking", cancellable: true, current: 0, total: 0 })).toBeUndefined();
  expect(progressPercent({ phase: "downloading", cancellable: true, current: 1, total: 1, bytes: 2048 }))
    .toBeUndefined();
  expect(progressPercent({ phase: "downloading", cancellable: true, current: 1, total: 4,
    bytes: 2048, bytesTotal: 4096 })).toBe(50);
  for (const step of ["Writing files", "Resolving deltas"]) {
    expect(progressPercent({ phase: "downloading", cancellable: true, current: 1, total: 4,
      detail: `${step} (1/4)` })).toBe(25);
  }
});

test("drops the YAML frontmatter of a skill document", () => {
  expect(skillBody("---\nname: demo\ndescription: Demo\n---\n# Demo\nBody\n")).toBe("# Demo\nBody\n");
  expect(skillBody("---\r\nname: demo\r\n---\r\n# Demo\r\n")).toBe("# Demo\n");
  expect(skillBody("# No frontmatter\n")).toBe("# No frontmatter\n");
  expect(skillBody("---\nname: unclosed\n")).toBe("---\nname: unclosed\n");
});

test("titles an install with its skill and other operations with what they do", () => {
  expect(operationTitle(t, snapshot({ label: { name: "demo", source: "owner/repo" } }))).toBe("demo");
  expect(operationTitle(t, snapshot())).toBe(t("operation.unnamed"));
  expect(operationTitle(t, snapshot({ kind: "check_updates" }))).toBe(
    t("operation.kind.check_updates"),
  );
  expect(operationTitle(t, snapshot({ kind: "deploy" }))).toBe(t("operation.kind.deploy"));
  expect(
    operationTitle(
      t,
      snapshot({ kind: "deploy", label: { name: "alpha", source: "Claude Code" } }),
    ),
  ).toBe(`${t("operation.kind.deploy")} · alpha`);
  expect(
    operationTitle(
      t,
      snapshot({ kind: "undeploy", label: { name: "alpha", source: "Claude Code" } }),
    ),
  ).toBe(`${t("operation.kind.undeploy")} · alpha`);
});

test("describes where an operation is", () => {
  expect(operationDetail(t, snapshot({ state: "queued" }))).toBe(t("operation.waiting"));
  expect(operationDetail(t, snapshot({ cancel_requested: true }))).toBe(t("operation.cancelling"));
  expect(operationDetail(t, snapshot())).toBe(t("operation.working"));
  expect(
    operationDetail(
      t,
      snapshot({
        state: "failed",
        error: { code: "NETWORK", message: "timed out", retryable: true },
      }),
    ),
  ).toBe(t("error.network"));
  expect(
    operationDetail(
      t,
      snapshot({
        progress: {
          phase: "downloading",
          cancellable: true,
          current: 1,
          total: 4,
          bytes: 2048,
          bytesTotal: 4096,
          detail: "Receiving objects (1/4)",
        },
      }),
      1024,
    ),
  ).toBe(
    [
      t("operation.phase.downloading"),
      "2.0 KB / 4.0 KB",
      "1.0 KB/s",
    ].join(" · "),
  );
  // Without a step label, downloading falls back to the numeric percentage.
  expect(
    operationDetail(
      t,
      snapshot({
        progress: {
          phase: "downloading",
          cancellable: true,
          current: 1,
          total: 4,
          bytes: 2048,
          bytesTotal: 4096,
        },
      }),
      1024,
    ),
  ).toBe(
    [t("operation.phase.downloading"), "50%", "2.0 KB / 4.0 KB", "1.0 KB/s"].join(" · "),
  );
  expect(
    operationDetail(
      t,
      snapshot({
        kind: "check_updates",
        progress: { phase: "checking", cancellable: true, current: 2, total: 5 },
      }),
    ),
  ).toBe([t("operation.phase.checking"), "2/5"].join(" · "));
});

test("lets the user cancel only what can still stop", () => {
  expect(isCancellable(snapshot({ state: "queued" }))).toBe(true);
  expect(isCancellable(snapshot({ progress: { phase: "downloading", cancellable: true } }))).toBe(true);
  expect(isCancellable(snapshot({ progress: { phase: "installing", cancellable: false } }))).toBe(false);
  expect(isCancellable(snapshot({ state: "queued", cancel_requested: true }))).toBe(false);
  expect(isCancellable(snapshot({ state: "failed" }))).toBe(false);
});

test("unknown Git transfer totals show received bytes and speed without object fractions", () => {
  for (const [language, expected] of [
    ["zh_cn", "下载中 · 已接收 18 MB · 2.0 MB/s"],
    ["en", "Downloading · Received 18 MB · 2.0 MB/s"],
  ] as const) {
    const t = translate(language);
    for (const detail of ["Receiving objects (1/1)", "skill · Receiving objects (7/20)"]) {
      const progress = { phase: "downloading", cancellable: true, current: 1, total: 1,
        bytes: 18 * 1024 * 1024, detail };
      expect(operationDetail(t, snapshot({ progress }), 2 * 1024 * 1024)).toBe(expected);
      expect(progressPercent(progress)).toBeUndefined();
    }
    expect(operationDetail(t, snapshot({ progress: { phase: "downloading", cancellable: true,
      current: 0, total: 1, bytes: 0, detail: "starting git" } })))
      .toBe(`${t("operation.phase.downloading")} · ${t("operation.git.starting")}`);
    expect(operationDetail(t, snapshot({ progress: { phase: "downloading", cancellable: true,
      current: 1, total: 1, detail: "Receiving objects (1/1)" } })))
      .toBe(`${t("operation.phase.downloading")} · ${t("operation.git.receiving_objects")}`);
    expect(progressPercent({ phase: "downloading", cancellable: true, current: 1, total: 1,
      detail: "Receiving objects (1/1)" })).toBeUndefined();
    expect(operationDetail(t, snapshot({ progress: { phase: "downloading", cancellable: true,
      current: 0, detail: "validating skill files" } })))
      .toBe(`${t("operation.phase.downloading")} · ${t("operation.git.validating")}`);
  }
});

test("local staging keeps its entry count through the final event and leaves other progress unchanged", () => {
  const staging = { phase: "downloading", current: 8192, detail: "staging files", cancellable: true };
  for (const [language, expected] of [
    ["zh_cn", "正在复制 · 已处理 8,192 个条目"],
    ["en", "Copying · Processed 8,192 entries"],
  ] as const) {
    const t = translate(language);
    for (const total of [undefined, 8192]) {
      expect(operationDetail(t, snapshot({ kind: "import_local", progress: { ...staging, total } })))
        .toBe(expected);
    }
    for (const phase of ["copying", "validating"] as const) {
      expect(operationDetail(t, snapshot({ kind: "import_local", progress: {
        phase, current: 1, total: 3, detail: "demo", cancellable: true,
      } }))).toBe(`${t(`operation.phase.${phase}`)} · 1/3 · demo`);
    }
    for (const kind of ["install", "import_url"] as const) {
      expect(operationDetail(t, snapshot({ kind, progress: staging })))
        .toBe(`${t("operation.phase.downloading")} · ${t("operation.git.staging")}`);
    }
  }
});
