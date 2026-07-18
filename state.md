# Project State

Updated: 2026-07-18 20:27 CST
Status: complete

## Goal
精简根 README，将深入说明拆入 docs，并统一中文全角、英文半角标点。

## Current phase
handoff

## Completed
- 已审阅 382 行、约 23 KB 的原 README 及现有 docs/design.md。
- 已确认工作区在任务开始时干净。
- 已将 README 精简至 146 行、约 5 KB，并拆出 5 份专题文档。

## Decisions
- 根 README 作为中文项目首页，保留快速决策和开箱使用所需内容。
- 详细契约、配置与运维、测试和 API 参考下沉到 docs，避免与设计文档重复。
- 中文叙述使用全角标点；英文文本和代码使用半角标点。
- npm 包纳入 docs，确保发布产物中的详细文档可用。

## Changed files
- README.md — 中文项目首页与快速接入。
- docs/contracts.md — 契约和适配判断。
- docs/usage.md — 运行模式与可选能力。
- docs/operations.md — 状态目录与运维。
- docs/testing.md — 测试与变异靶场。
- docs/api.md — 公共 API 参考。
- docs/design.md — 修正文档入口与演示契约表述。
- package.json — 将 docs 纳入 npm 发布文件。
- state.md — 本次文档重构检查点。

## Verification
- 公共导出与 src/index.mjs 人工对照 — 通过。
- npm test — 88 项通过，0 项失败。
- Markdown 相对链接检查 — 7 份文档全部通过。
- 中文正文标点检查 — 通过；代码块和链接目标按各自语法排除。
- git diff --check — 通过。
- npm pack --dry-run --json（临时缓存）— 通过，docs 全部进入发布清单。

## Next action
None — complete.

## Blockers and risks
- None.
