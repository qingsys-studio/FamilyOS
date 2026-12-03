# Family OS — H4 冻结基线与 H5 交接

日期：2026-11-09
状态：H1/H2/H3/H4-1/H4-2 已有相应实测成果；H4-2 Canary 清理的 Homarr 侧尚需确认。

## 1. 已冻结的架构原则

- A+ 架构：统一门户、独立网关、应用注册、业务独立部署与可单独销售、逻辑模块隔离。
- 五个 P0：统一入口；应用注册/挂载；整业务多容器生命周期；应用独立运行；逻辑隔离。
- Windows + Docker Desktop 保持。优先复用 Homarr 原生能力；不得为了接入 Family OS 要求现有项目修改业务 API 或破坏独立性。
- 既有 PROD 容器、Compose、数据卷、数据库、密钥、业务源码不得在未确认归属、备份与用户授权前改动。

## 2. 当前实现与实测证据

### H1 — Homarr 门户
- Homarr 镜像：ghcr.io/homarr-labs/homarr:v2.12.0。
- `homarr-poc`，本机入口 `http://127.0.0.1:7575`，私有看板 `familyos`。
- 看板 ID：`ptl7ii00tz96e02ob0nf5zxd`。
- 原有 myLedger、家庭成长银行、世界历史时空画布卡片，浏览器已实测正常跳转、重启持久化通过。

### H2 — Docker 只读发现
- Homarr 通过独立 socket-proxy 观察容器，已实测容器发现及 POST 禁止（403）。
- 只读能力不等于整业务 Compose 生命周期管理；不要将 Docker socket 暴露到宿主公网。

### H3 — Gateway
- 独立 Nginx `familyos-gateway-poc`，本机 `127.0.0.1:7580`。
- `ledger.familyos.test` => 主机端口 8091；`bank.familyos.test` => 8090；`history.familyos.test` => 5180。
- 三业务根路径正常；路径前缀方案不作为默认接入模式。
- Gateway 脚本：`registry-poc/Invoke-FamilyOSGateway.ps1`；注册表：`registry-poc/apps.json`。
- Plan / Apply、候选 Nginx 配置检查、热加载、三个业务 HTTP 200 已通过。
- 新增 Canary 端口 8299，HTTP 200；撤销后 HTTP 404；Canary 测试容器已删除。
- 注意：HTTP 200 不等于登录、写入、OAuth、WebSocket 等任意应用全面验收。

### H4-1 — 更新已有 Homarr 应用
- 三条应用通过固定 Homarr App ID 更新访问地址，API 回读及浏览器入口通过。
- myLedger App ID：`oiifaz7ejm26fviw6qsrnta2`。
- 家庭成长银行 App ID：`c79gst8kg5876ghr458nd388`。
- 历史时空画布 App ID：`rgzc069a4en8vr20j8m0vots`。
- Homarr API Key 需为 Read/Write；Read-only Key 可以读取但 PATCH 返回 403。密钥不得写入文件或外发。

### H4-2 — 新应用自动入驻 / 幂等
- `registry-poc/Sync-HomarrBoard.ps1` 已实测正确读取原有 7 条看板 App 关联。
- Canary 创建：App ID `vkwalj8fig6399vgkhigtszh`；卡片 ID `fiqpvtiv3460nq4di6d8q8ch`。
- 新增后 Homarr App 7 -> 8；看板 item 10 -> 11；再次 Plan / Apply 均 KEEP / KEEP-CARD，不重复添加。
- Gateway 恢复为三应用，Canary 路由 404，Canary 容器已删除，`apps.json` 从 `apps.before-h42-20261109-144714.json` 恢复，测试前状态保存到时间戳快照。
- **未由最新终端日志证实**：Canary 的 Homarr 应用和卡片是否已由用户在 UI 中删除；需要确认最终回到 7 应用 / 10 看板项。不要因 Gateway 已清理便假设 Homarr 也自动清理。
- 跨 Gateway 与 Homarr 的统一事务回滚、Hosts/DNS 自动化、任意 Web 兼容性、全部异常路径尚未完成，不得夸大为全面一键接入。

## 3. 目录与资产（用户 Windows 本地）
- `E:\01_Work\01_PersonalProjects\015-FamilyOS\homarr-poc`
- `E:\01_Work\01_PersonalProjects\015-FamilyOS\gateway-poc`
- `E:\01_Work\01_PersonalProjects\015-FamilyOS\registry-poc`
- Gateway 配置历史备份：`gateway-poc/registry-backups/`。
- Homarr 应用记录备份：`registry-poc/homarr-backups/`。
- Registry 历史快照：`registry-poc/apps.before-*`、`apps.h42-before-cleanup-*` 等。
- 以上为已知目录与日志中的备份名称，不代表本助手能访问 Windows E: 盘或已经做了系统级可恢复备份。

## 4. 当前未完成的 P0 与下一步

**H5 / P0-3：整业务多容器生命周期管理**。不要再无目的扩展 Homarr 前端功能。

1. H5-1 只读发现：`docker ps -a`、`docker compose ls -a`；按 myLedger、家庭成长银行、历史画布核对 PROD/DEV Compose project、service、container、网络、数据库、卷、健康检查、依赖、真实工作目录。
2. H5-2 定义“业务组”注册模型：每业务的 Compose 文件路径、project name、环境 (DEV/PROD)、可用动作、保护等级、健康聚合；与 Web App Registry 关联但不能混淆。
3. H5-3 只读状态展示、依赖图和状态汇总。优先在专用 Canary Compose 进行完整启动/停止/恢复/失败注入的演练，绝不先动已有 PROD。
4. H5-4 设计授权门禁（预览操作、确认范围、生产保护、备份检查、日志审计）；获用户单独授权后才能进行真实生产操作测试。

## 5. 不走偏原则

- 不重建已通过的 Homarr、Gateway 或 Registry；修复必须保持兼容和回滚路径。
- 不把独立容器的启停等价于整个业务生命周期；整套业务可能含 Web/API/DB/Worker。
- 不把“镜像构建、数据库迁移、密钥管理、备份恢复”偷偷纳入初始启停 PoC。
- 不批量读出或展示 `docker inspect` 全量内容、环境变量、密码或 API Key。
- 所有当前结论区分：实测通过 / 推断 / 尚未验证。

下一步给用户的唯一实际操作：在 PowerShell 获取只读容器清单和 Compose 清单，不执行 `up/down/stop/rm/prune`。
