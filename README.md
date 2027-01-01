# 合盖保活（@local/dsh-lid-keep-awake）

[English](README.en.md) | 中文

**只要 DSH 上还有任务在跑，Mac 合上盖子也不休眠、网络不断；全部空闲后，自动恢复系统默认的合盖休眠。**

输入框下方会有一枚咖啡杯徽章，告诉你现在合盖安不安全：

![合盖保活徽章](docs/preview.svg)

| 徽章 | 含义 | 你应该做什么 |
|---|---|---|
| ☕ **合盖保活中**（绿色） | 已实测系统禁止了合盖休眠 | 放心合盖走开 |
| ☕ **正在接管**（灰色） | 守护进程还没把开关落下去（最多几秒） | 稍等片刻再合盖 |
| ☕ **合盖保活未生效**（橙色） | 插件在跑，但 root 守护进程缺失 | 运行一次 `node scripts/setup.mjs` |
| 不显示 | 所有任务已结束（含 30 秒宽限期） | 合盖会正常休眠，不耗电 |

---

## 它做什么

插件盯着 DSH 的全部活动，任意一项在跑就算「忙」：

- 会话回合（主会话、子智能体、Agent Teams 成员）；
- 后台任务（`run_in_background` 的命令、后台子智能体）；
- 手动 `/compact`（跑在 `maintenance` 阶段，没有普通回合，插件单独盯它的括号事件）。

忙碌时它让系统保持「合盖也运行」；全部结束并静默 30 秒后，恢复默认的合盖休眠。

**合盖期间任务结束也不会空耗电**：恢复默认休眠的同时，如果检测到「盖子关着 + 键鼠已空闲 ≥2 分钟」，守护进程会主动 `pmset sleepnow` 让机器真正睡下去——只把开关恢复成「允许睡」是不够的，因为合盖事件已经发生过了，别的 App 的防休眠断言（音乐播放器、Electron 应用、音频守护进程）还可能让机器整夜不睡。

---

## 为什么需要额外装一次特权守护进程

`caffeinate` 的电源断言只能挡住**空闲休眠**，管不了合盖：盖子合上是 macOS 另一条独立的休眠触发路径。合盖保持运行只有一个正规开关——`pmset -a disablesleep 1`，而它是 **root 权限**的。

所以架构拆成两半：

```
┌──────────────────────────────┐        ┌────────────────────────────────┐
│ DSH Host（普通用户权限）      │        │ launchd root 守护进程            │
│                              │        │ ai.deepseek.dsh-lid-keepawake  │
│  每 4 秒判断有没有任务在跑     │        │ 每 5 秒读心跳                    │
│         ↓ 有                 │        │ 心跳未过期 → disablesleep 1      │
│  写 ~/.dsh/lid-keep-awake/   │───────▶│ 心跳过期   → disablesleep 0      │
│      heartbeat = 现在 + 45 秒 │  文件  │ 若盖子关着且已空闲 ≥2 分钟，      │
│         ↓ 全部空闲            │        │ 再补一发 pmset sleepnow          │
│  写 heartbeat = 0            │───────▶│ （只回收自己设过的 1，见 marker） │
└──────────────────────────────┘        └────────────────────────────────┘
```

这带来三个性质：

- **崩溃安全**：DSH 被 `kill -9`、插件被禁用、整机崩溃——只要没人续心跳，守护进程在 45+5 秒内把 `disablesleep` 恢复成 0，不会把电脑永久钉在「不睡」。
- **不覆盖用户设置**：守护进程只在「自己把 0 改成 1」时留一个 marker，恢复时只认这个 marker。你本来就用 `pmset disablesleep 1` 干了别的事，它不会擅自帮你改回 0。
- **降级不骗人**：root 守护进程没装时退回 `caffeinate -i`（只能防空闲休眠），徽章显示橙色，明确告诉你合盖仍会睡。

### 文件位置

| 路径 | 作用 |
|---|---|
| `~/.dsh/lid-keep-awake/heartbeat` | 心跳：保持到哪个 epoch 秒为止 |
| `~/.dsh/lid-keep-awake/status.json` | 当前状态（活动数、模式、实测结果、界面轮询计数） |
| `/Library/LaunchDaemons/ai.deepseek.dsh-lid-keepawake.plist` | root 守护进程定义 |
| `/usr/local/libexec/dsh-lid-keepawake/watchdog.sh` | root 守护进程脚本 |
| `/usr/local/libexec/dsh-lid-keepawake/VERSION` | 已安装守护进程的版本 |
| `/Library/Application Support/dsh-lid-keepawake/` | marker 与守护进程日志（root 可读，查日志要 `sudo`） |

---

## 安装

**要求**：macOS（`pmset` 是 macOS 专有）；DeepSeek Harness `0.4.1-alpha.1` 或更新的 0.4.x 版本（清单里的 `engines.dsh` 为 `^0.4.1-alpha.1`）；Node.js 22 或更新。插件是纯 JavaScript，没有构建步骤，从 git 安装不需要额外的 `allowBuilds` 许可。

已按 0.4.1-alpha.1 安装包源码核对并适配：前台 shell 命令注册的 attached 任务已由所属 Agent 回合覆盖，不再计入后台任务，只有 detach 晋升为后台任务后才计入；job 监听忽略高频的 `output`/`progress`，改为在 `registered`/`detached`/`stopping`/`settled`/`removed` 时重扫。已移除 0.3 起便不存在的 workflow 事件监听；Client 在 locale 服务就绪后才注册文案与渲染徽章。

从 GitHub 安装（`v1.0.3` 是标签，也可以省略跟 `main`）：

```sh
dsh plugin --profile <profile> add github:Rayzenchen/dsh-lid-keep-awake#v1.0.3
```

从本地目录安装：

```sh
dsh plugin --profile <profile> add /path/to/dsh-lid-keep-awake
```

在 Desktop 应用里，也可以让 agent 用 `plugin_manager` 的 `install_bundle` 装同一个 spec。装完**刷新页面**。

### 首次设置：装一次 root 守护进程

插件本身无法切换 root 开关，所以第一次使用要跑一次安装脚本：

```sh
# 在插件包目录里
node scripts/setup.mjs
```

它只会弹出**一次 macOS 管理员密码框**（系统对话框，不是 DSH 的审批），之后所有开关都不再需要密码。

> 实现细节：macOS 的 TCC 连 root 都不让读 `~/Documents`、`~/Desktop` 这类受保护目录，所以脚本会先把 `helper/install.sh` 暂存到 `/tmp` 再交给 osascript 执行（跑完即删）。

其他命令：

```sh
node scripts/setup.mjs --status      # 看插件版本、守护进程版本/状态、SleepDisabled、心跳、活动数
node scripts/setup.mjs --uninstall   # 卸载守护进程并恢复默认合盖休眠
node scripts/setup.mjs --version     # 打印插件版本
```

**升级插件后**：如果 `--status` 提示守护进程版本落后，重跑一次 `node scripts/setup.mjs` 即可；守护进程脚本本身没变时，不重跑也不影响功能。

---

## 配置

在 profile 的 `cordis.patch.yml` 里覆盖 `dsh-lid-keep-awake` 这一行：

```yaml
- id: dsh-lid-keep-awake
  name: '@local/dsh-lid-keep-awake'
  config:
    enabled: true            # 总开关
    graceSeconds: 30         # 最后一次活动结束后再多保持 N 秒（防止步骤之间抖动）
    minBatteryPercent: 10    # 用电池且电量 ≤ 该值时放弃保活（0 = 关闭该保护）
    maxHoldHours: 12         # 连续保活的硬上限；到点强制释放，0 = 不设上限
    reconcileSeconds: 30     # 兜底重扫间隔（事件是主信号，这只是保险）
    debug: false             # 每个 tick 都打日志
```

- `enabled: false`：立刻把心跳写成 0，并在 5 秒内恢复默认休眠；徽章不再显示。
- `maxHoldHours` 是给「检测出错」兜底的：正常任务不会跑满 12 小时；万一状态卡住，也不至于让合盖的机器耗到没电。
- 配置写错（未知键、类型不对）会在加载时报错，不会静默忽略。

---

## 状态与排查

```sh
node scripts/setup.mjs --status
```

输出示例：

```
plugin:       1.0.3
helper:       installed (v1.0.3)
daemon:       loaded
SleepDisabled: 1 (lid-close sleep disabled)
heartbeat:    1795621336 (until 2026-11-25 15:42:16Z, fresh)
state:        active=true mode=lid-closed busy=4/0/0 route=registered polls=483
```

`status.json` 里几个关键字段：

| 字段 | 含义 |
|---|---|
| `active` | 插件是否正在持有保活 |
| `busy.{agents,compactions,jobs}` | 正在跑的会话 / 手动压缩 / 后台任务数 |
| `scan.agents` | 具体哪些会话在跑（排查「任务明明结束了还保活」） |
| `observed.sleepDisabled` | 实测的 `pmset` 状态；绿色徽章只认它 |
| `ui.route.registered` / `ui.polls` | 徽章的取数通道是否注册、界面是否真的在轮询 |
| `hold.{since,capped}` | 本轮保活从什么时候开始、是否撞到 `maxHoldHours` |

**常见故障对照**：

| 现象 | 先看 | 多半是 |
|---|---|---|
| 徽章不显示，但合盖确实不睡 | `ui.polls` 是否为 0、`ui.route.registered` | 取数通道问题（DSH 升级后路由迁移），保活本身正常 |
| 徽章橙色 | `helper.plist` / `helper.loaded` | root 守护进程没装或被系统更新清掉 |
| 徽章一直灰色 | `observed.sleepDisabled` | 守护进程没在跑（`launchctl print system/ai.deepseek.dsh-lid-keepawake`） |
| 任务结束仍不睡 | `scan.agents` | 还有别的会话/后台任务在跑；或任务结束时你正在用键鼠（不会强睡） |

---

## 卸载

```sh
node scripts/setup.mjs --uninstall          # 先恢复默认合盖休眠并移除守护进程
dsh plugin --profile <profile> remove @local/dsh-lid-keep-awake
```

`--uninstall` 只移除守护进程；`~/.dsh/lid-keep-awake/` 里的心跳和状态文件留着无妨，也可以手动删除。

---

## 安全与限制

- **别把它塞进包里合盖跑。** 合盖不睡时机器仍在散热，放在封闭背包里可能过热；Apple 默认禁止合盖不睡也有这个考虑。放桌上/通风处没问题。
- **电池保护**：默认电量 ≤10% 且未接电源时主动放弃保活（让电脑正常睡）；`minBatteryPercent: 0` 可关闭。
- **崩溃兜底**：45 秒心跳 TTL + 5 秒轮询，DSH 异常退出不会导致电脑永久不睡。
- **硬上限**：连续保活超过 `maxHoldHours`（默认 12 小时）强制释放。
- **只认 DSH 自己的任务**：你在终端里手起的 dev server、下载、编译**不在**保活范围里。
- 合盖期间屏幕物理熄灭是正常的；「不断网」指系统不睡、Wi-Fi 保持关联。
- 仅支持 macOS。

---

## 开发

```sh
node test/mock.test.mjs        # 宿主逻辑：活动检测、僵尸回合、心跳契约
node test/client.test.mjs      # 客户端契约：模块装载、locale、composer dock 槽位、主题变量
sh test/watchdog.test.sh       # 守护进程逻辑：释放、主动入睡、开盖不睡（dry-run，不碰真实 pmset）
node test/manifest.test.mjs    # 发布完整性：清单、版本、插件页标题/描述/详情图/图标
```

插件页展示信息来自：

- `locale/zh.json` / `locale/en.json` 的 `meta.title`、`meta.description`、`meta.detail`；
- `docs/DETAIL.zh.md` / `docs/DETAIL.md`（每个只有一行图片）与 `docs/preview.svg`；
- `icon.svg`（插件图标）。

## 许可

MIT。见 [LICENSE](LICENSE)。
