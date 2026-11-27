# Bot → Agent 团队：技术方案

基线：`36f11a21e3594b881c2f9737a401661dc74de24f`。见 [PRD](bot-agent-team-prd.md)。本方案取代上一版「话题级团队配置」；旧原型不作为迁移来源。

## 已核对的现状

`AgentProfile` 是 Dashboard 的可复用执行配置（CLI、模型、工作目录、沙盒等），不是飞书 Bot 身份。 `agents.json` 的 `links[botAppId] = agentId` 当前只给一个 Bot 关联一个 Profile；保存关联和同步到 `bots.json` 是两个既有步骤。实际会话仍使用已经生效的 Bot/CLI 配置。一个 Profile 可以被多个 Bot 复用。这些约束见 `src/dashboard/agent-profiles-model.ts`、`agent-profiles-api.ts` 和 [Agent 配置设计](2026-10-15-agent-profiles.md)。

## 配置原型

- 保持 `links` 为主 Agent 的唯一来源。可选 `botTeams[appId]` 只保存 `revision`、主角色说明和 `{agentId, role}[]`。不在第二处写主 Agent，也不生成额外飞书 Bot。
- UI 在现有 Agent 页增加 Bot 团队分区。改主 Agent 走原有关联/同步流程；团队保存只配职责和协作者，先检查主 Agent 已存在。没有团队的 Bot 原样运行。
- `GET/PUT /api/agents/bot-teams/:appId` 使用现有 Dashboard 管理鉴权、请求大小约束和全局跨站写保护。基于已配置的 Bot/Agent 判定，不由浏览器传入运行命令。保存必须同时匹配所见主 Agent 与版本，防止过时编辑覆盖。主 Agent 不可重复为协作者，协作者 ID 不重复，最多六位；有协作者时不允许通过旧入口直接解除/删除主 Agent。有成员绑定的 Agent 先解绑再删。
- 配置与已有 `agents.json` 用同一文件锁、原子写入；无新增配置文件或升级脚本。旧版 Dashboard 不识别新字段：如需回退，先保留 `agents.json` 副本，避免旧版写入时丢团队字段。原型保存不会派发、切换活跃会话或创建运行身份。

## 底层协作下一步

1. **绑定不等于可执行。** 运行时解析 Bot 本轮生效的团队和 Profile 版本，以开跑时快照保留可追溯性。协作者是同一 Bot 管理下的独立执行身份，不是另一飞书 Bot。现有 headless 入口可验证 worker 生命周期，但目前以配置过的 Bot 后端为参数；要复用先引入受信任的 Profile-to-runtime 层，不能直接把 Profile ID 当 Bot ID。
2. **主 Agent 发现和委派。** 宿主在可信会话能力内提供列团队、派发、查状态、取消。发起的 Bot/话题/轮次从宿主提取，模型只能选已注册的成员 ID，不能指定任意进程、路径或凭据。首期单层、限制并发、明确交付物；角色提示不授予额外权限。
3. **执行隔离。** 同一个 Bot 的不同话题共用团队配置，但不共享子会话上下文、任务结果、凭据。协作者通过可落实的沙盒/只读快照获得显式材料；不能确保隔离就拒绝。先在假仓库验证两个不同运行后端，稳定后才扩大权限或接真实数据。
4. **轮次和状态。** 任务键含 Bot、父会话、父轮次和任务 ID，先登记意图，再调用可幂等执行的驱动。子轮归属由宿主验证。终态先于启动回执到达时缓存并核验，结果只结算一次，不写入后来一轮；等候超时不等于子 Agent 停止，中断请求被接受也不作「已取消」展示。重启时核对已登记的子轮，不盲目新建。
5. **现有工作不变。** 修改协作者不重启主 Agent，不覆盖当前话题的人工设定。用户明确更换主 Agent 时沿用同步和生效规则。现有多话题派发、项目群和 Workflow 维持原义。

## 相关工作

- [#3588](https://github.com/deepcoldy/botmux/issues/3588) / [fork #1](https://github.com/acllm/botmux/pull/1)：从私聊新建一个飞书专属群，给多个 Bot 应用角色并按依赖开工。本提案配置的是单一 Bot 下的多个 Profile，不新建群或要求能 @ 每个协作者。该案例的回执反序测试值得借鉴。
- [无群会话与等待语义](https://deepcoldy.github.io/botmux/headless-session.html)：可等待或读取指定结果，客户端等待超时后执行可能仍在继续，不能当作停止。
