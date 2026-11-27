# BotMux 本地隔离试运行

目标是让分支和正在用的 master 可以并存。先用**不需要飞书或模型凭据**的本地 Bot 验证 Dashboard，再按下文用独立 Feishu 测试 App 验证真实话题。任何一步都不要把 master 的 `bots.json`、数据目录、token 或 Agent 登录目录复制过来。

## 无凭据实验（Linux / macOS）

在实验分支的 checkout 下安装依赖并编译（仓库当前要求 Bun 1.4.4）：

```sh
bun install --frozen-lockfile
bun run build
bun --no-env-file scripts/dev-isolated.ts init --lane followup --base-port 42300
bun --no-env-file scripts/dev-isolated.ts start --lane followup
bun --no-env-file scripts/dev-isolated.ts status --lane followup
bun --no-env-file scripts/dev-isolated.ts url --lane followup
# 验证完成后：
bun --no-env-file scripts/dev-isolated.ts stop --lane followup
```

在 Mac 打开最后一条 `url` 命令打印的本机 Dashboard 链接。这个链接带本地管理凭证，不要贴到群、Issue 或共享日志。选择「数字员工 → Agent → Bot 团队」，创建主 Agent 和协作 Agent、关联隔离试验 Bot，然后切队列/即时跟进并保存。配置写到这个 lane 的 `home/.botmux/agents.json`，可以重新打开确认；**这不会实际启动协作模型或连接飞书**。不要通过 Dashboard 改写 synthetic Bot 的底层运行配置：启动器发现 registry 或 .env 被改会拒绝，防止无意连到真实服务。

- 每个 checkout、系统用户、lane 使用独立的私有临时目录；`init` 打印目录和端口。状态路径以私有 `HOME/.botmux`、明确的 `BOTS_CONFIG` 和 `SESSION_DATA_DIR` 为准；这个版本的 `BOTMUX_CONFIG_DIR` 不是独立配置入口。
- Dashboard 固定 `127.0.0.1:42300`、守护进程 IPC 为 base+32、终端代理为 base+64。换并行 lane 时给不同的端口块（至少相距 85）。启动先检查 Dashboard 与终端代理各自的 21 端口区间，以及 IPC 端口，碰撞就拒绝；不将 Dashboard 自动退回的端口认作成功。
- 子进程只拿白名单环境，不继承主账户 token、进程/会话 ID、启动项、系统用户总线或原命令 PATH。运行使用本 checkout 的 `dist` 和当前绝对 Bun 路径。固定 PTY，另给私有 tmux 目录并拒绝 tmux/hc 命令。停止前校验内核进程出生身份及 lane 标记，不按端口、进程名或 PID 文件盲停。
- `stop` 保留日志和配置，便于重启继续验证。临时目录可能被系统清理；这是 pilot，不是长期安装。某些云命令环境会在命令结束时回收后台进程；在这类环境把 start/status/stop 放在同一次执行。建议用 Mac 自己的终端保留试运行实例。
- 这不是 OS 级安全沙盒，不应在里面运行不可信插件或代码。当前脚本明确拒绝启动真实 Feishu Bot。

### 自动化验证

有编译产物后：

```sh
BOTMUX_TEST_ISOLATED_BUN="$(command -v bun)" bun run test -- test/dev-isolated.test.ts
```

该测试使用会被清理的本地 API-only Bot 和假 master 哨兵：验证实际 supervisor、Dashboard 授权和 Bot 团队写入，确认写入只落到 pilot、master 哨兵和监听仍然存在、停止后 pilot 没有存活进程且三个端口均不再监听。不使用真实账号。

## 单独验证飞书（手动，勿借用 master 的 App）

1. **先建一个新的 Feishu 自建应用**，取名字如「BotMux 分支试验」。用只有你和这个测试 Bot 的测试群，不要加入 Oncall/生产群。确认其 App ID 与 master 所用的每一个 App ID 都不同：核对当前 master 的管理界面或实际 `BOTS_CONFIG` 和默认 `~/.botmux/bots.json`。如果不知道 master 正在用哪个 registry、或无法确认两者不同，先不启动测试 Bot。同一个 App ID 同时开多条飞书长连接时，一条事件会被随机分发到其中一个客户端。即使 HOME 和端口不同，也可能抢走 master 的消息。
2. 在分支 checkout 中完成上面的本地验证，再在新的私有目录初始化手动试验环境。不要复用脚本创建的 synthetic lane。为 test app 使用单独的授权范围和事件订阅；仅填写测试用户身份和测试仓库。用权限为 0600 的新文件记录测试 App 的 `larkAppId` / `larkAppSecret`（在编辑器里录入，不要放进 shell 参数、历史或群消息）。如需真实模型，单独给测试工作区配置测试模型授权，不要挂载或复制 master 的凭据和 Agent HOME。
3. 在 Mac Bash/Zsh 里准备私有根目录和**确认空闲**的另一段端口（下面是例子，先核对 Dashboard +0–20、IPC +32、代理 +64–84 均空闲）。启动和停止都要走同一包装函数：

```sh
# 从实验分支 checkout 执行；下面不复制任何现存配置。
PILOT_CHECKOUT="$(pwd -P)"
PILOT_BUN="$(command -v bun)"
PILOT_ROOT="$(mktemp -d /tmp/botmux-feishu-pilot.XXXXXX)"
PILOT_HOME="$PILOT_ROOT/home"
PILOT_CONFIG="$PILOT_HOME/.botmux"
PILOT_BASE=42500
umask 077
mkdir -p "$PILOT_CONFIG/data" "$PILOT_ROOT/bin" "$PILOT_ROOT/tmp" \
  "$PILOT_ROOT/tmux" "$PILOT_ROOT/xdg" "$PILOT_ROOT/work"
touch "$PILOT_CONFIG/.env" "$PILOT_CONFIG/bots.json"
printf '仅编辑这个测试 registry：%s\n' "$PILOT_CONFIG/bots.json"
# 编辑 bots.json，只放一个已经核对 ID 的新测试 App。
# Bot 显式设 backendType: "pty"，workingDir 指向 test checkout，
# allowedUsers 只放测试用户。不要添加 master 的 env 或 Bot。

pilot_botmux() (
  cd "$PILOT_CONFIG" || exit 1
  env -i HOME="$PILOT_HOME" USERPROFILE="$PILOT_HOME" \
    PATH="$PILOT_ROOT/bin:${PILOT_BUN%/*}:/usr/bin:/bin" SHELL=/bin/sh \
    XDG_CONFIG_HOME="$PILOT_ROOT/xdg" XDG_RUNTIME_DIR="$PILOT_ROOT/xdg" \
    TMPDIR="$PILOT_ROOT/tmp" TMUX_TMPDIR="$PILOT_ROOT/tmux" \
    BOTS_CONFIG="$PILOT_CONFIG/bots.json" SESSION_DATA_DIR="$PILOT_CONFIG/data" \
    BOTMUX_FENCED_RUN=1 BACKEND_TYPE=pty BOTMUX_DISABLE_ORPHAN_TMUX_REAP=1 BOTMUX_TOPIC_SEARCH=0 \
    BOTMUX_DASHBOARD_HOST=127.0.0.1 BOTMUX_DASHBOARD_EXTERNAL_HOST=127.0.0.1 \
    BOTMUX_DASHBOARD_PUBLIC_READONLY=false BOTMUX_DASHBOARD_PORT="$PILOT_BASE" \
    BOTMUX_DAEMON_IPC_BASE_PORT="$((PILOT_BASE + 32))" \
    BOTMUX_WEB_PROXY_BASE_PORT="$((PILOT_BASE + 64))" \
    WEB_HOST=127.0.0.1 WEB_EXTERNAL_HOST=127.0.0.1 BOTMUX_WORKER_HTTP_HOST=127.0.0.1 \
    "$PILOT_BUN" --no-env-file "$PILOT_CHECKOUT/dist/cli.js" "$@"
)

pilot_botmux start
pilot_botmux status
pilot_botmux dashboard current
# 只在新 App 的测试群验证；结束时：
pilot_botmux stop
```

不运行 `start --autostart`、系统服务或自动更新。不用裸 `botmux stop`，它可能解析到 master。测试完先确认新 Bot 停止、master 仍正常，再按需要撤销测试 App token 和清理这个明确的私有目录。手动 Feishu 流程未使用真实凭据运行，安装依赖、Feishu 事件订阅及模型登录仍需你在 Mac 确认。
