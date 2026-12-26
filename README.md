# ci-dedup（GitHub Action）

[![GitHub 访问](https://visitor-badge.laobi.icu/badge?page_id=github/dtapps/ci-dedup-action)](https://github.com/dtapps/ci-dedup-action) [![GitHub 最新版本](https://img.shields.io/github/v/release/dtapps/ci-dedup-action?style=flat)](https://github.com/dtapps/ci-dedup-action/releases) [![GitHub 距离上次发布](https://img.shields.io/github/release-date/dtapps/ci-dedup-action)](https://github.com/dtapps/ci-dedup-action) [![GitHub Release 下载数](https://img.shields.io/github/downloads/dtapps/ci-dedup-action/total?logo=github&color=blue)](https://github.com/dtapps/ci-dedup-action) [![GitHub 仓库年龄](https://img.shields.io/github/created-at/dtapps/ci-dedup-action)](https://github.com/dtapps/ci-dedup-action) [![许可证](https://img.shields.io/github/license/dtapps/ci-dedup-action?style=flat)](LICENSE)

跳过同一提交、同一矩阵配置下已经成功执行过的 CI 任务。常用于消除同一个 PR 上 `push` 与 `pull_request` 双触发带来的重复构建：先完成的 run 留下成功记录，后开始的 run 直接跳过整个构建 Job。

## 功能特性

- 按提交、分支、工作流文件和展开后的矩阵 Job 名精确匹配历史记录。
- 跨事件去重：`push` 与 `pull_request` 共享同一个去重键，互为可见。
- Job 名归一化：自动忽略 Job 名中的事件名（末尾的 `(push)` 或括号内的 `, push`）。
- 兼容可复用工作流：`workflow_call` 下 GitHub 会给 Job 名加 `<调用方 job 名> / ` 前缀，`job_name` 仍填被调用 Job 名即可命中。
- 二次校验：不仅要求历史 run 整体成功，还要求对应的矩阵 Job 本身成功。
- 可选失败也跳过：传 `skip_on_failure: true` 后，历史 `failure` 的 Job 也视为已执行过；默认仍只认 `success`。
- 安全降级：API 查询失败时输出 `skip=false`，CI 照常继续，绝不误跳过。
- 可追溯：输出 `matched_run_id`，可直接定位命中的历史运行。

## 快速开始

### 前置条件

- Token 需要 `actions: read` 权限（默认 `${{ github.token }}` 已具备，权限被收紧时需显式声明或传入 PAT）。
- 建议配合 workflow 级 `concurrency` 排队使用，否则两个 run 同时启动时都查不到对方（见下方「竞态处理」）。

### 推荐用法：轻量 ci_dedup_check Job + 构建 Job 整体跳过

把去重检查放进独立的轻量 Job，由它输出 `skip`；构建 Job 用 `needs` 拿到这个输出，在 Job 级整体跳过。这样不必给每个步骤加 `if`，命中时整个构建 Job 显示为 skipped。

```yaml
name: 推送请求

on:
  push:
    branches: ['**']
  pull_request:

# 关键：同一提交的 push 与 pull_request 进入同一组，后来者排队等前一个跑完。
concurrency:
  group: ci-${{ github.event.pull_request.head.sha || github.sha }}
  # 必须为 false：让后者排队，而不是取消前者（取消后就没有成功记录可查）。
  queue: max
  cancel-in-progress: false

permissions:
  contents: read
  actions: read

jobs:
  # 轻量检查 Job：只调用本 Action，不做 checkout、不编译。
  ci_dedup_check:
    name: 检查去重
    runs-on: ubuntu-latest
    outputs:
      skip: ${{ steps.dedup.outputs.skip }}
      matched_run_id: ${{ steps.dedup.outputs.matched_run_id }}
    steps:
      - name: 检查 CI 去重
        id: dedup
        uses: dtapps/ci-dedup-action@main
        with:
          workflow_file: push.yml
          # 与下方 build Job 的名称一致（事件名会被自动归一化）
          job_name: 构建 (Linux, X64, ${{ github.event_name }})

  # 构建 Job：命中历史成功记录时整体跳过，无需给每个步骤加 if。
  build:
    name: 构建 (Linux, X64, ${{ github.event_name }})
    needs: ci_dedup_check
    if: needs.ci_dedup_check.outputs.skip != 'true'
    runs-on: ubuntu-latest
    steps:
      - name: 检出代码
        uses: actions/checkout@v7

      - name: 构建
        run: echo "build"
```

要点：

- `group` 必须用 `github.event.pull_request.head.sha || github.sha`：PR 事件的 `github.sha` 是临时合并提交，两边取值不同；PR 头提交才是两种事件共享的值。
- `queue: max` 让同组最多 100 个 run 排队（默认 `queue: single` 只留 1 个 pending、新的会取消旧的），保证每个触发的 run 都按 FIFO 走完去重流程。
- `cancel-in-progress` 必须为 `false`，让后一个 run 排队等待；若为 `true`，前一个会被取消，去重就失去依据。注意 `queue: max` 不能与 `cancel-in-progress: true` 同用。
- `job_name` 要与被检查的 Job（这里是 `build`）的名称一致，事件名不用手动去掉，Action 会自动归一化。
- Job 级 `if` 可用 `needs`，但**不能**用 `steps` 和 `matrix`。因此矩阵 Job 无法按矩阵项逐个在 Job 级跳过；矩阵场景请看下方「矩阵 Job 怎么办」。

### 矩阵 Job 怎么办

Job 级 `if` 拿不到 `matrix` 上下文，`needs.<ci_dedup_check>.outputs` 也无法区分矩阵项，所以矩阵 Job 不能靠轻量 ci_dedup_check Job 按项跳过。两种办法：

1. **步骤级跳过**：在矩阵 Job 内加 `if: steps.dedup.outputs.skip != 'true'`，只给耗时步骤加即可。
2. **拆成多个独立 Job**：每个平台/架构写一个非矩阵 Job，各自配一个轻量 ci_dedup_check Job，用 `needs` 整体跳过。

## 参数说明

| 参数              | 类型   | 必填 | 默认值                | 说明                                                                                                     |
|-------------------|--------|------|-----------------------|----------------------------------------------------------------------------------------------------------|
| `token`           | string | 否   | `${{ github.token }}` | 具有 `actions: read` 权限的 Token；权限被收紧时可传入 PAT                                                |
| `workflow_file`   | string | 是   | —                     | 工作流文件名，例如 `push.yml`                                                                            |
| `job_name`        | string | 是   | —                     | 展开后的矩阵 Job 名；事件名会被归一化后比较                                                              |
| `os`              | string | 否   | —                     | 可选校验：传入时要求 `job_name` 含该字面量，不传则直接用 `job_name` 匹配                                 |
| `arch`            | string | 否   | —                     | 可选校验：传入时要求 `job_name` 含该字面量，不传则直接用 `job_name` 匹配                                 |
| `branch`          | string | 否   | 自动推断              | 分支名；默认取 PR 头分支或当前 `github.ref`，通常无需传入                                                |
| `skip_on_failure` | string | 否   | `'false'`             | 为 `'true'` 时历史 `failure` 的 Job 也视为已执行过而跳过；`cancelled` / `timed_out` / `skipped` 仍不命中 |

## 输出

| 输出             | 类型   | 说明                                                  |
|------------------|--------|-------------------------------------------------------|
| `skip`           | string | `"true"` 表示已成功过、应跳过；`"false"` 表示继续执行 |
| `matched_run_id` | string | 命中的历史成功 run ID；未命中时为空字符串             |

## 去重原理

1. 去重键统一为 `pull_request.head.sha || context.sha`：PR 事件下 `github.sha` 是临时合并提交，Runs API 记录的 `head_sha` 却是 PR 头提交，两者必须统一才能跨事件匹配。
2. 分支默认取 `pull_request.head.ref` 或去掉 `refs/heads/` 前缀的 `github.ref`，保证 push 与 PR 对同一分支取值一致。
3. 用 `workflow_id` + `head_sha` + `branch` 查询历史 run，**不按事件过滤**，所以 push 与 PR 的记录互相可见。
4. 跳过当前 run，只保留 `completed` 的历史 run，结论默认为 `success`；`skip_on_failure: true` 时放宽到 `success` 或 `failure`。
5. 逐个拉取该 run 的 Job（取每个 Job 名的最新一次尝试），移除 Job 名中的事件名后与传入的 `job_name` 比较（精确相等，或可复用工作流下归一化后以 ` / <job_name>` 结尾），且要求该 Job 的结论在上述允许范围内。
6. 命中则输出 `skip=true` 和 `matched_run_id`；未命中或 API 异常则输出 `skip=false`。

## 竞态处理

同一个 PR 的一次 push 会同时触发 `push` 和 `pull_request` 两个 run。如果它们几乎同时启动，双方查历史时对方都还没结束，就会都判定为“未成功过”而重复执行。

推荐在 workflow 层用 `concurrency` 排队解决：

- `group` 用统一的 PR 头提交，确保两种事件进入同一组。
- `queue: max` 让同组最多 100 个 run 依次排队；`cancel-in-progress: false` 让后一个 run 等待前一个跑完再开始，此时 Action 才能查到成功记录并跳过重复构建。
- 若设为 `true`，前一个会被取消，没有成功记录可查，去重失效。

其它方案：

- **源头避免**：push 只保留 `branches: [main]`，其余分支靠 PR 触发，从源头不产生重复。缺点是完全放弃了 push 场景的即时反馈。
- **Action 内轮询**：检测到同键的 `in_progress` run 后等待重试。当前未实现；它会占用 runner 空等且增加 API 调用，不如排队干净。

## 限制

- 默认要求历史 run **整体**成功；若同一次运行里其它 Job 失败，即使目标 Job 已成功也不会命中。这是刻意保守的策略；`skip_on_failure: true` 可放宽到 `success` / `failure`，但 `cancelled` / `timed_out` / `skipped` 仍不命中。
- Job 只取每个名称的最新一次尝试；若最新一次失败而更早一次成功，不会命中。
- `job_name` 是必填且应唯一；`os` / `arch` 为可选校验，仅在传入时才要求 `job_name` 含对应字面量。
- tag push 场景下分支推断可能不匹配（`github.ref` 形如 `refs/tags/xxx`），建议显式传入 `branch`。

## 常见问题

### Q: 为什么两个 check 还是都跑了？

检查是否缺少 `concurrency`、是否设成了 `cancel-in-progress: true`，或 Job 名归一化后是否与 `job_name` 一致。Action 日志会打印仓库、工作流、分支、提交、事件、系统与任务，逐项核对即可。

### Q: 提示「job_name 必须包含传入的系统和架构」？

你传了 `os` / `arch`，但 `job_name` 里没有对应字面量。要么把值写进 Job 名（例如 `构建 (ubuntu-latest, X64, push)`），要么不传 `os` / `arch`（它们本就是可选的）。

### Q: 提示 API 查询失败？

Token 缺少 `actions: read` 权限。Action 会输出 warning 并令 CI 继续，但本次不会去重。

### Q: 能不能不逐个步骤加 `if`？

可以，用上面的推荐用法：把检查放进轻量 ci_dedup_check Job，构建 Job 用 `needs.ci_dedup_check.outputs.skip != 'true'` 整体跳过。GitHub Actions 没有「提前结束 Job、跳过剩余步骤」的机制，步骤级判断只能在每个要跳过的步骤上加 `if`；而 Job 级可以整体跳过。

### Q: 矩阵 Job 能用轻量 ci_dedup_check Job 整体跳过吗？

不能按矩阵项逐个跳过。Job 级 `if` 的可用上下文只有 `github`、`needs`、`vars`、`inputs`，不含 `matrix`，且 `needs.*.outputs` 无法区分矩阵项。矩阵场景请改用步骤级 `if`，或把每个平台/架构拆成独立 Job。

## 许可证

MIT License
