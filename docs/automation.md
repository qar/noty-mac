# 用项目事件启动本地 AI

右键菜单栏的 Noty 图标，选择「事件自动化 → 新建规则」。也可以从主界面左侧的闪电图标进入。

1. 选择 Noty 中已有的 Plane 或 ntfy 订阅。
2. 选择项目。已接收过的 Plane 项目可直接从下拉框选择，也可输入项目 ID。ntfy 填项目名称。消息里有项目标记时按标记匹配，缺少标记时匹配标题和正文。Plane 还可指定工单新建、更新或新增评论。
3. 选择本地 AI 程序和 Git 仓库，再填写提示词。选了 Git 仓库时，Noty 从该仓库的本地当前提交创建独立 worktree。仓库留空时，使用程序配置的工作目录。
4. 展开「运行参数」可以为这条规则填写参数，每行一项。留空时使用程序的运行参数。保存规则后，下一条符合条件的事件就会启动程序。左侧可查看执行记录。

表单将规则保存为 Markdown。点击规则列表的「编辑」可以修改触发条件、提示词或启用状态。规则目录也可从列表上方的文件夹图标打开。以下示例说明如何用 Markdown 配置周报和交付规则。

## 让 Codex 处理收到的 Plane 工单

如果本机 Codex 已安装 `qar-plane-task`，选好 Codex 和对应的 Git 仓库，在「提示词」填入以下内容。

```text
请使用 $qar-plane-task 处理下方事件数据中 url 对应的 Plane 工单。
请在 Noty 提供的当前 worktree 中继续处理，沿用这个工单已有的分支和 PR。
先查看工单的最新状态和评论，再处理仍需推进的事项。
```

Noty 会在提示词末尾附上工单链接 `url`、编号、标题、描述和本批事件。保存规则后，下一条匹配的事件会提供实际工单链接。

- 同一条规则下，同一个工单共用一条执行记录。选了 Git 仓库时，后续执行沿用该工单的 worktree。
- 程序运行期间，新事件会先排队。当前程序成功退出后，Noty 把等待的事件交给后续进程，每次最多 8 条。同一条投递只入队一次。
- 执行失败或中断时，Noty 会保留待处理事件。从执行详情点击「重试失败步骤」可继续处理。显式清理干净的 worktree 后，下次执行会重新检出保留的分支。
- 如果通知来源配置了 Plane API 密钥，且 Noty 能确认事件由该密钥对应的账号发出，该事件会跳过项目自动化。

## 配置 Plane 和本地 AI

1. 在「设置 → 通知」中添加 Plane 来源，并确认一条新任务或评论能出现在 Noty 提醒中。接入方法见 [Plane 通知](plane-notifications.md)。
2. 为该来源填写 Plane API 密钥。按标签或标题匹配评论时，Noty 会用密钥读取工单详情。自动提交 PR 的规则还需要给任务发评论、改状态的权限。
3. 在「设置 → 本地 AI」中添加并启用本地程序。规则的 `agent` 要与程序显示名称一致。将 Prompt 传递方式设为标准输入，并逐行填写命令参数。

Codex 沿用本机 CLI 配置的模型服务和凭据。使用 OpenAI 账户时，可以运行 `codex login status` 检查登录。使用 CC Switch 等中转时，以该中转的配置和实际测试结果为准。

在程序的「命令 → 模型」填写模型 ID。程序测试、工作流和匹配的自动化规则都使用此模型。留空时，CLI 按原有参数和配置选择模型。Codex、Claude Code 和 Gemini CLI 使用「模型」字段覆盖同一命令中的模型选项。Ollama 的 `run` 命令可通过该字段替换模型参数。自定义命令可以在运行参数中用 `{{model}}` 指定模型的位置。

下面用 `codex` CLI 配置两个程序。可以从「Codex CLI」模板开始。运行参数的第一行是 `exec`，最后一行是 `-`。保存后点击「运行测试」，验证 CLI 能通过标准输入接收 Prompt 并返回结果。

| 显示名称 | 可执行命令 | 运行参数，每项一行 |
| --- | --- | --- |
| Codex 周报 | `codex` | `exec`、`--sandbox`、`read-only`、`--skip-git-repo-check`、`-` |
| Codex 开发 | `codex` | `exec`、`--sandbox`、`workspace-write`、`-` |

将「Codex 开发」的工作目录设为本机小程序 Git 仓库，供「运行测试」使用。自动化交付时，Noty 会在本次执行创建的 worktree 里启动它。开发程序的超时可设置为 30 分钟。

模型服务在本机运行时，可在该程序的「代理」中选择「不使用」来直连。「继承系统」会继承 Noty 启动环境中的代理变量。需要代理访问其他服务时，可选「自定义」，并将本机服务使用的地址加入 `NO_PROXY`。

可以在运行参数的 `exec` 后加一行 `--ephemeral`，让每次运行使用临时 Codex 会话。工作流的执行记录和日志由 Noty 保存。

在启动规则前，确认对应的 Plane 通知只来自你信任的来源。使用中转 Worker 时，将 ntfy topic 的发布权限留给中转服务。把 API 密钥保存在通知来源设置中。

## 用 TRV 工单更新周报

在规则目录中创建 `trv-weekly.md`。将示例的工作区、项目 ID 和周报路径换成实际值。周报所在目录需要已经存在。标题含有 `TRV` 时匹配。如果项目使用固定的 TRV 标签，可以把 `titleContains` 换成 `labelId`。

```markdown
---
id: trv-weekly
name: 更新 TRV 周报
enabled: false
agent: Codex 周报
when:
  workspace: rtitek
  projectId: 11111111-1111-4111-8111-111111111111
  events: [issue.created, issue.updated, issue.commented]
  titleContains: TRV
reportFile: /Users/your-name/Documents/weekly-report.md
---
用简体中文更新这条 TRV 工单的周报进展。
第一行使用「- [任务号或任务名称](任务链接)：当前进展」。
有必要时增加一行缩进，写明阻塞、验证结果或下一步。
保留旧条目中仍成立的信息。只写资料中有依据的进展。
```

1. 在「事件自动化」点击「检查规则」，确认规则显示「已停用」。
2. 将文件内的 `enabled` 改为 `true`。再次检查规则，确认显示「已启用」。
3. 在测试工单中修改一次状态或添加评论。打开自动化执行，检查「更新周报」的状态。
4. 打开周报。Noty 会新增一个带任务链接的条目。对同一任务再次更新时，Noty 会替换该任务的条目并保留周报其他内容。

周报由 Noty 写入。agent 只需输出完整的 Markdown 条目。Noty 使用成对的 HTML 注释标记工单条目。移动条目时一起移动两条标记。换周时可以归档旧周报，再为当前周使用原路径，或修改规则的 `reportFile`。

## 自动处理温湿度传感器工单

使用本机已有的小程序 Git 仓库。确认 `origin` 的读取和推送地址都对应指定的 GitHub 仓库，并在终端用 `gh auth status` 检查登录。Noty 使用「设置 → 常规」中的 worktree 目录。Git 需要能从本机读取目标分支、创建提交并推送功能分支。

在规则目录中创建 `sensor-miniapp.md`。用实际的项目、指派人和目标状态 UUID 替换示例值。

```markdown
---
id: sensor-miniapp
name: 处理温湿度传感器小程序工单
enabled: false
agent: Codex 开发
when:
  workspace: rtitek
  projectId: 22222222-2222-4222-8222-222222222222
  events: [issue.assigned]
  assigneeId: 33333333-3333-4333-8333-333333333333
  titleContains: 温湿度传感器
delivery:
  directory: /Users/your-name/projects/sensor-miniapp
  githubRepository: your-org/sensor-miniapp
  baseBranch: develop
  stateId: 44444444-4444-4444-8444-444444444444
---
阅读工单和仓库说明。只处理这条工单涉及的小程序代码。
使用仓库约定的方式运行测试和构建，并汇报实际执行结果。
```

启用这条规则后，用一张测试工单验证。把符合条件的工单新指派给规则指定的账号。创建工单时已指派给该账号也会触发。

1. Noty 核实当前指派人，拉取 `origin` 上的目标分支，并创建独立的功能分支和 worktree。
2. agent 在 worktree 内修改代码并验证。agent 确认验证通过后，Noty 提交变更、推送功能分支并创建 PR。
3. Noty 将 PR 链接写入 Plane 评论，然后把任务移到 `stateId` 对应的状态。通常可选「待审查」一类状态。
4. 在执行详情核对 worktree 路径、PR 链接和各步骤状态。同一规则对同一工单使用一次交付记录。

### 查看配置用的 ID

从 Noty 提醒展开「原始 JSON」。工作区一般在 `workspace_slug`。项目 ID 在 `data.project` 中，展开对象时取 `id`。标签 ID 可从工单事件的 `data.labels` 或 `data.label_ids` 读取。指派新增事件的 `activity.new_identifier` 是新指派人的 ID，也可使用 Plane 的 `GET /api/v1/users/me/` 查询当前账号 `id`。

使用项目的 `GET /api/v1/workspaces/<workspace>/projects/<projectId>/states/` 查询状态列表，取目标状态的 `id`。也可在测试工单上手动移入目标状态，从该事件的 `activity.new_identifier` 读取它。

## 检查和恢复执行

- 查看「事件自动化」页面顶部的「活跃任务」。这里显示正在处理的工单、当前步骤、运行时长、worktree 和当前事件批次。点击任务可以打开执行详情。
- 执行详情中的「Plane 事件」显示已接收事件总数和当前批次。当前批次为空时，说明已接收事件全部处理完成。菜单栏右键菜单中的「事件自动化」会显示进行中的任务数量。
- 保存规则后，下一条 Plane 消息会使用新配置。规则只接收保存之后发布的事件。启用前已经收到的提醒可继续在提醒列表查看。
- 规则按工作区和项目匹配。`labelId` 和 `titleContains` 都填写时，两个条件都要命中。标题匹配忽略大小写。`issue.assigned` 依据新增指派人匹配。
- Noty 在线时在后台执行，主窗口可以关闭。退出或休眠期间的补收范围取决于 ntfy 的缓存。已入队的执行保存在本机，运行中退出的步骤会标为「已中断」。
- 修复权限、网络或本地环境后，打开执行详情并点击「重试失败步骤」。Noty 会保留已成功的步骤，并在重试时检查已有的 PR 和评论。
- Codex 开发程序建议将「超时时间（秒）」设为 1800。60 秒只适合快速测试，读取工单、附件和仓库后通常不够。若本地模型中转返回 502，先确认中转服务可用，再点击「重试失败步骤」。
- 在执行详情可停止当前步骤。将规则设为 `enabled: false` 可暂停接收新事件。已经入队的执行使用入队时保存的规则。
- 通用规则可用 `workingDirectory` 指定本机目录，并在正文说明操作。每条规则选择 `workingDirectory`、`reportFile` 或 `delivery` 其中一项。
