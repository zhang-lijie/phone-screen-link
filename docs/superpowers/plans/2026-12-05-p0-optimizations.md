# 计划：P0 优化执行（phone-screen-link）

日期：2026-12-05
状态：**已完成**
范围：分析报告中 P0 五项 + 流式超时/断连决策。
方式：TDD，每个修复先加/改测试，跑 `npm test` 验证。

## 任务

- [x] 0. 基线：`npm test` → 510 通过 / 1 失败（`connection-service.test.mjs:852` mDNS 时序用例，非本次改动）。
- [x] 1. API Key 不再是硬前置
  - `server/chat-preflight.mjs` `probeModel`：无 apiKey 时不发送 `authorization` 头，仍可探测。
  - 测试：`tests/chat-preflight.test.mjs` 新增无 key 的 `checkModel` / `testModel` 成功用例。
- [x] 2. preflight 异步化
  - `server/chat-preflight.mjs`：默认 runner 从 `spawnSync` 改为异步 `execFile`，保留 timeout 与 stdio ignore。
  - 测试：断言执行期间事件循环仍有 tick。
- [x] 3. 流式 agent 模型超时 + 断连
  - `server/chat-agent.mjs` `runAgentTurnStream`：加 `AbortSignal.timeout` + JS setTimeout 竞速，并合并调用方 signal（断连），超时抛可读错误。
  - `server/bridge.mjs` `/chat/stream`：`req.on('close')` → `res.on('close')`。
  - 测试：流式超时用例 + 断连 signal 传递用例。
- [x] 4. 截图累积裁剪
  - `server/chat-agent.mjs`：模块级 `trimScreenshots()`，非流式与流式共用；只保留最近 2 张截图，更早的降级为 `[older screenshot omitted]`。
  - 测试：3 步连续截图只剩 2 张图 + 1 个占位。
- [x] 5. adb 超时 + maxBuffer
  - `server/adb.mjs` `defaultRunner`：`timeout: 5000`、`maxBuffer: 8MB`，导出常量。
  - 测试：常量断言 + `node --check`。
- [x] 6. 全量 `npm test`：**515 通过 / 1 失败**（同一 mDNS 时序用例，与改动无关）。

## 验收

- [x] `npm test` 全绿（除基线既有失败项）。
- [x] 无 API Key 的局域网模型可启用聊天（探测逻辑层面）。
- [x] preflight 不再阻塞事件循环（异步）。
- [x] 流式请求有超时、客户端断开能中断。
- [x] 多步截图不导致请求体膨胀。
- [x] adb 调用有超时与缓冲上限。

## 备注

- `AbortSignal.any` 需要 Node 18.17+/20.3+；当前环境 Node v26，README 也以 v26 验证，但 `package.json` 尚无 `engines` 字段（未在本轮改动范围内）。
- 未做端到端真机验证；流式断连行为建议按 README 冒烟清单复核。

---

# 追加：P1 安全三项（同日完成）

- [x] 6. `testModel` Key 外带
  - `server/chat-preflight.mjs`：`normalizeBaseUrl()` 只接受 http/https 且不允许 URL 内嵌凭据；`testModel` 仅在提交地址与已存地址一致时才回退使用已存 Key。
  - 测试：`tests/chat-preflight.test.mjs` +2（异地 baseUrl 不发 Key、非 http 直接拒绝）。
- [x] 7. 安装向导 serial 注入
  - `installer/server.py`：新增 `SERIAL_RE` / `normalize_serial()`；写配置时过滤非法值，`make_start_script()` 对非法 serial 抛 `ValueError`。
  - 测试：`tests/installer_test.py` +3。
- [x] 8. `install.sh` 完整性校验
  - 版本与 URL、SHA256 变量化（支持 env 覆盖用于测试）；下载后校验 SHA256（sha256sum/shasum），失败即退出；`[ -n "$SRC" ]` 断言。
  - v1.3.0 发布包 SHA256：`ab418f44dc4c97bc045272d3c95ec408fcf8dc03658bbe12694532300c3d582a`。
  - 测试：`tests/installer_test.py` +2（错误校验和拒绝安装、固定值断言）；README 与 `scripts/make-release.sh` 补充发版更新提示。
- [x] 9. 工具链：新增 `npm run test:installer`；修正 2 个因 macOS 支持而过时的 Python 检测测试。

## 最终验证

- `npm test`：519 通过 / 0 失败（此前偶发的 mDNS 时序用例本次通过）。
- `npm run test:installer`：28 通过 / 0 失败。
- `sh -n install.sh` 与所有改动的 `.mjs` 文件 `node --check` 均通过。

## 追加：修复偶发失败的 mDNS 用例

- 现象：`connection-service.test.mjs:852` 在全量套件下约 50% 概率失败，断言「fake adb mDNS 子进程必须已启动」。
- 根因：测试的假时钟只给 mDNS 子进程约 750ms 窗口；负载下 Node 子进程尚未写出 pid 文件就被 expiry 的 abort 杀死，而测试是在 discovery 返回后才开始等 pid 文件，已经来不及。
- 修复（仅测试）：窗口放宽到约 4s，测试超时 8s→12s，返回时限 3s→6s；保留「expiry 终止真实子进程」的验证意图。
- 验证：隔离运行 12/12、全量运行 8/8 通过；最终全量 `npm test` 519/519。

---

# 追加：架构去重、轮询与工程化（同日完成）

- [x] 10. 校验去重：`shared/validation.mjs` 新增 `normalizeHost/normalizePort/errorDetail/redactedErrorDetail/redactedError`；`server/bridge.mjs` 与 `server/connection-service.mjs` 改为共用，删除本地重复实现；新增 `tests/shared-validation.test.mjs` 5 项。
- [x] 11. 请求体样板去重：`bodyError(res, body)` 收敛 11 处 `TOO_LARGE`/`INVALID_JSON` 重复块。
- [x] 12. 路由表：`handleRequest` 的 19 个 if 分支改为 20 条 `ROUTES` 表项 + 独立 handler 函数；`node --check` 与全量测试通过，行为不变。
- [x] 13. `/health` 去重：复用 `deviceState()` 的设备列表判断在线，不再额外执行 `adb get-state`（wifi 模式仍用 `isOnline`）；新增桥测试断言。
- [x] 14. 前端轮询：两个 3s 定时器合并为 `pollAll()`，页面隐藏时暂停；设备轮询加 `pollDevices()` 隐藏暂停；新增 `tests/ui-polling.test.mjs` 2 项，更新源码形状断言。
- [x] 15. 工程化：`scripts/watch.mjs` + `npm run watch`；`.github/workflows/test.yml` 跑 `npm ci`、`npm test`、`npm run test:installer`；`package.json` 加 `engines.node >= 20.3`（`AbortSignal.any`）。

## 最终验证（全部改动）

- `npm test`：527 通过 / 0 失败。
- `npm run test:installer`：28 通过 / 0 失败。
- `sh -n install.sh`、改动文件 `node --check`、`npm run watch` 启动冒烟均通过。

## 未完成（需真机/浏览器验证后再动）

- CSP meta：引擎会动态创建 worker/blob 与使用内联样式，无浏览器实测时贸然收紧会打断投屏。
- 前端每 token DOM 写入 / 拖拽重排的 rAF 合批：收益明确但需浏览器性能实测确认不引入时序问题。

---

# 真机冒烟结果（2026-12-06）

环境：USB 手机 `2FD0221C09004177`（已授权），Node v26 / adb / uvx 齐全，引擎已构建。
以 `PHONE_SERIAL=2FD0221C09004177 npm start` 启动，覆盖已失效的无线配置。

- ✅ 清单 1：工具链齐全；`uvx --from ghost-in-the-droid android-agent-mcp --help` 首次下载（openai/sqlalchemy）后成功。
- ⚠️ 首次启动 ghost MCP 因 25s 超时被禁用（下载耗时）；手动预热后重启恢复，日志无 `ghost MCP server failed to start`。后续已将超时提高到 120s。
- ✅ 浏览器投屏验证：`http://127.0.0.1:8000/` 页面正常加载、无 CSP/脚本错误；设备连接状态正确、分辨率 522×1080、视频/触摸 canvas 尺寸一致；手机解锁后画面正常显示（锁屏时黑屏为 Android keyguard 已知限制）。
- ✅ CSP：`web/index.html` 加 `Content-Security-Policy`，只允许 self 资源 + 控制桥 `:8100` + ws/wss；真机浏览器验证无违规、画面正常。首次只写 `connect-src 'self'` 会拦住桥请求，已修正。
- ✅ rAF 合批（低风险部分）：`scheduleChatScroll()` 把每 SSE 事件的 `scrollTop = scrollHeight`（强制同步布局）合并为每帧一次；harness 加可控 rAF，新增 `tests/ui-scroll-batch.test.mjs` + 源码断言；浏览器刷新验证无错误。
- ⏸ 暂缓（需真机流式/拖拽验证）：每 token `textContent +=`（与 tool 行交错会乱序、且 `hasDetail` 依赖同步完成）、分隔条 pointermove 的多次 rect、MutationObserver 全子树扫描。聊天流当前受模型 429 阻塞，改这些无法端到端验证。
- ✅ 清单 2：`/health` = `{ok:true, online:true, serial:2FD0221C09004177, mode:usb}`。
- ✅ 清单 3：`/api/chat-config` 正常，`hasApiKey:true` 且 Key 未回传。
- ✅ `/api/chat-preflight`：`ghost.available:true`。
- ✅ 清单 7（锁屏门禁）：按电源键使 `mWakefulness=Asleep` 后，`POST /chat` 返回「请先解锁」、`steps: []`，模型与工具均未调用；随后 `input keyevent 224` 唤醒，`mWakefulness=Awake`。
- ✅ 清单 8（按键回归）：`POST /keyevent home/back` 均 `{"ok":true}`；`am start` 打开 `com.android.settings/.HWSettings` 后发 BACK，前台 Activity 回到桌面/Termux。
- ❌ 清单 4–6（自然语言控制、截图回灌、越权拒绝）：**阻塞**。模型端点 `chat/completions` 返回 `429 token-plan 1-month quota has been exhausted`（重置时间 01-01 16:00 UTC）。`/v1/models` 返回 200 但无法实际调用。

收尾：`npm run stop` 停止 1 个进程，8000/8100 端口释放，无 ghost 子进程残留。

### 后续修复：ghost 首次启动超时

- `scripts/start.mjs`：`GHOST_START_TIMEOUT_MS` 25s → 120s 并导出；注释说明首次下载场景。
- `tests/start.test.mjs`：新增常量边界断言（≥120s、≤180s）。
- `README.md`：对应说明由 25 秒改为 120 秒。
- 验证：`npm test` 528/528、`npm run test:installer` 28/28。
- 注意：本机 uvx 缓存已预热，无法在同等条件下复测冷启动；120s 是依据真机实测下载耗时设定的上限，仍需新环境确认。
