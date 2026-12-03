# Family OS｜应用注册与 Gateway 自动化 PoC v0.1

基线日期：2026-11-09。针对现有 Windows + Docker Desktop 的 `015-FamilyOS`；**此包尚未在用户主机执行**。

## 做到了什么

- 单一 `apps.json` 清单维护 3 个已验证的项目入口，以及今后新项目的 `id` 和上游端口。
- `Invoke-FamilyOSGateway.ps1`：**Plan（默认，只读运行环境）→ Apply（备份、生成、校验、热加载、逐域名 HTTP 测试，失败恢复）→ Rollback**。
- `Sync-LocalHosts.ps1`：可选的本机 hosts 增量维护；未来多设备部署应该升级为 DNS，不是给每台机器永久修改 hosts。
- `Sync-HomarrApps.ps1`：**可选**，基于 Homarr 官方 REST API 的应用列表、创建及更新。不会删除应用、不会删除或重排看板。已有 3 张卡片的 App ID 不变，更新现有 App URL 后原卡片继续引用该 App。

## 明确没做到

- 尚未自动创建 Homarr **Board 中的新卡片**。这是下一段接口接线，不能把「注册 App」误认为「放置 Board widget」。
- 没有通配 DNS、HTTPS、SSO、业务多容器启停；不修改三个 PROD 的数据库/Compose/代码。
- 自动回滚仅覆盖 Nginx 本地文件及热加载；若可选 Homarr API 发生部分成功/失败，必须单独校对，**不是跨系统事务**。
- HTTP 200 只属于首页 smoke；真正业务回归仍须用浏览器和应用接口检查。
- 固定仅支持 `host.docker.internal:<port>` 和 `*.familyos.test:7580` 的单机 PoC，避免任意路由/SSRF 风险。

## 第一次验证（先不改变现有网关）

1. 将本包解压为 `E:\01_Work\01_PersonalProjects\015-FamilyOS\registry-poc\`。**不要**覆盖 `gateway-poc` 或 `homarr-poc` 目录。
2. Windows PowerShell 打开 `registry-poc` 目录，执行：

```powershell
Set-Location 'E:\01_Work\01_PersonalProjects\015-FamilyOS\registry-poc'
.\Invoke-FamilyOSGateway.ps1 -Mode Plan
```

应输出候选路径并执行一次性隔离 Nginx 语法验证；不会更改运行中的 Gateway，不重启任何 PROD。

3. 审查 `gateway-poc\nginx.registry.candidate.conf` 后，应用：

```powershell
.\Invoke-FamilyOSGateway.ps1 -Mode Apply
```

会创建 `gateway-poc\registry-backups\before-*.conf`，替换同一个已挂载的 `nginx.conf` 文件的**内容**并热加载，无需重建容器；通过 `curl --resolve` 自动检查三个入口。若校验/测试异常，会尝试恢复原文件与 reload。

4. 浏览器验证：

- `http://ledger.familyos.test:7580/`
- `http://bank.familyos.test:7580/`
- `http://history.familyos.test:7580/`

5. 如需人工回滚本次网关配置：

```powershell
.\Invoke-FamilyOSGateway.ps1 -Mode Rollback
```

`Rollback` 将选最新 `registry-backups` 配置。日后可由用户明确指定版本的增强版替代。

## 将来新增第 4 个 Web 项目

在 `apps.json` 的 apps 数组中添加，例如：

```json
{
  "id": "newapp",
  "name": "新项目",
  "description": "测试项目",
  "upstreamPort": 8200,
  "enabled": true,
  "iconUrl": "https://example.org/static/newapp-icon.png"
}
```

条件：应用已在 Windows 主机 `8200` 监听且从 Docker 容器可经 `host.docker.internal:8200` 访问；`iconUrl` 是 Homarr 新应用 API 的必填项，不应该使用示例 URL 执行真实注册。

然后执行 `Plan` + `Apply`。浏览器使用前再以**管理员 PowerShell**执行：

```powershell
.\Sync-LocalHosts.ps1 -Mode Plan
.\Sync-LocalHosts.ps1 -Mode Apply
```

`--resolve` 测试可以在没有 hosts 文件记录时运行，因此网关验证和浏览器 DNS 验证是两个不同阶段。

## Homarr API 接线（可选，不要提前导入 API Key）

只有当你希望把三个 Homarr App 的点击地址也改为网关域名时，才需要创建 Homarr API Key。管理中心 → 工具 → API 与 MCP 下可查看本机 API 规范；API Key 在 Homarr 中创建后**只在自己的 PowerShell 里输入**，不可发送到聊天或写入 `apps.json`。

```powershell
.\Sync-HomarrApps.ps1 -Mode Plan
.\Sync-HomarrApps.ps1 -Mode Apply
```

会按 **已有应用名称或目标 URL** 寻找记录，保留原图标与已有 App ID，创建新应用时必须提供实际图标 URL；**不会**自动给新应用添加 Board 卡片（目前仍需要手动添加）。如果 Homarr 中发现重名、接口权限错误或返回意外数据，停止后人工核查。

Homarr v2.12.0 相关官方文档：
- https://homarr.dev/docs/management/api/
- https://homarr.dev/api-reference/apps/appRouter-all/
- https://homarr.dev/api-reference/apps/appRouter-create/
- https://homarr.dev/api-reference/apps/appRouter-update/
- https://homarr.dev/api-reference/boards/boardRouter-addItem/

## 安全提醒

- 所有脚本只针对 Family OS PoC 网关或 Homarr 应用记录；不操作现有生产容器。
- 不在 API 脚本或日志中保存密钥。API Key 长期有效，建议创建专门有限权限 Key；保留安全存储方式，必要时在 Homarr 后台撤销。
- 如 Windows PowerShell 执行策略拦截，不要全局禁用安全策略；使用当前会话受限的替代方案并核验文件来源。
- 先维护 `apps.json` 单一事实源；未来可将 DNS、网关、Homarr 同步纳入受控事务工作流。
