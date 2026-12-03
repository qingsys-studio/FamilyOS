# Family OS Desktop 非 Web 工具接入规范（v0.2.0）

本规范只覆盖桌面端调度的本地程序、目录、文档和脚本。Web 子系统仍由 `routing` 决定在内部子窗口还是系统浏览器打开。

## 1. 安全边界与前提

- 只有当前页面的 `origin` 与 `homarrUrl` 的 `origin` 完全一致时，才允许触发本地启动。`http://127.0.0.1:7575` 与 `http://localhost:7575` 不是同一个来源。
- 启动地址必须是 `https://local.familyos/launch/<appId>`。`appId` 不在 `apps` 白名单中会被拒绝。
- 可执行文件与脚本只使用配置里的 `path` 和 `args`。进程以 `shell: false`、`detached: true`、`stdio: 'ignore'` 启动，并立刻 `unref()`。参数不会经过 `cmd.exe`，因此不能靠拼接字符串执行任意命令。
- `folder` 与 `file` 只调用 `shell.openPath()`。路径不存在时不会打开。

## 2. 四类非 Web 工具配置规范

`apps` 的键就是 `appId`。四种 `type` 都要有 `name`、`type`、`path`、`args`。`args` 必须是字符串数组，没有参数时写 `[]`。`cwd` 只允许出现在 `exe` 和 `task` 上，填写后启动时会检查该目录存在。

| type | 用途 | 必填 | 选填 | 启动方式 |
|---|---|---|---|---|
| `exe` | 桌面软件 | `name` `type` `path` `args` | `cwd` | `spawn(path, args)` |
| `folder` | 打开目录 | `name` `type` `path` `args` | 无 | `shell.openPath(path)` |
| `file` | 打开文档 | `name` `type` `path` `args` | 无 | `shell.openPath(path)` |
| `task` | Node / Python 脚本 | `name` `type` `path` `args` | `cwd` | `spawn(path, args)`，`path` 是解释器或程序本身 |

Windows 路径在 JSON 里写成双反斜杠。下面四段可以直接复制到 `apps` 中，再改成自己的路径。

```json
"obsidian": {
  "name": "Obsidian",
  "type": "exe",
  "path": "D:\\soft\\Obsidian\\app\\Obsidian.exe",
  "args": []
}
```

```json
"projects-dir": {
  "name": "个人项目目录",
  "type": "folder",
  "path": "E:\\01_Work\\01_PersonalProjects",
  "args": []
}
```

```json
"integration-guide": {
  "name": "工具接入规范",
  "type": "file",
  "path": "E:\\01_Work\\01_PersonalProjects\\015-FamilyOS\\TOOL_INTEGRATION_GUIDE.md",
  "args": []
}
```

```json
"daily-script": {
  "name": "日报脚本",
  "type": "task",
  "path": "C:\\Program Files\\nodejs\\node.exe",
  "cwd": "E:\\01_Work\\01_PersonalProjects\\015-FamilyOS",
  "args": ["scripts\\daily-report.js"]
}
```

Python 脚本同样把解释器放在 `path`，脚本文件放进 `args`，不要写成一整条命令：

```json
"backup-script": {
  "name": "备份脚本",
  "type": "task",
  "path": "C:\\Users\\the_z\\AppData\\Local\\Programs\\Python\\Python312\\python.exe",
  "cwd": "E:\\scripts",
  "args": ["backup.py"]
}
```

## 3. 路由分流规则速查

新窗口按下面的顺序处理，先命中的规则生效：

1. 主机名是 `local.familyos`，且路径是 `/launch/<appId>`：走白名单本地启动，不打开网页。
2. 协议不是 `http:` 或 `https:`：拒绝，不交给操作系统。
3. 主机名命中 `routing.externalHosts`：强制用系统浏览器打开。这是逃生通道，优先级高于后面的内部规则。
4. 满足任一内部条件时，在 Family OS 子窗口打开：与 `homarrUrl` 同源、`allowLoopback` 为真且主机是 `localhost` / `127.x.x.x` / `::1`、`allowPrivateNetwork` 为真且主机属于 `10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、命中 `internalHosts`，或命中旧字段 `internalOrigins`。
5. 其余 `http` / `https` 链接交给系统浏览器。

`internalHosts` 中的 `*.familyos.test` 只匹配带点号的子域，例如 `ledger.familyos.test`。它不匹配 `familyos.test` 本身，也不匹配 `evilfamilyos.test`。根域名需要再写一条精确规则 `"familyos.test"`。

```json
"routing": {
  "allowLoopback": true,
  "allowPrivateNetwork": true,
  "internalHosts": ["familyos.test", "*.familyos.test"],
  "externalHosts": ["github.com"]
}
```

## 4. 标准接入 SOP（3 步免打包）

1. 托盘菜单选择「打开配置目录」，编辑其中的 `config.json`，在 `apps` 增加一条白名单。
2. 托盘菜单选择「重新加载配置」。失败时会弹窗，并继续使用上一份可用配置。
3. 在 Homarr 新增卡片，链接填写 `https://local.familyos/launch/<appId>`。`<appId>` 与配置里的键一致，例如 `https://local.familyos/launch/obsidian`。

开发态修改项目根目录的 `config.json` 后，同样用托盘「重新加载配置」。不需要重新打包。

## 5. 排障指南

托盘菜单选择「打开日志目录」，查看 `logs\family-os.jsonl`。每一行是一条 JSON，字段包含 `time`、`status` 和 `appId`。`rejected` 表示被安全规则拒绝，`failed` 表示路径或进程启动失败，`started` 表示已拉起。

常见错误：

| 现象 | 原因 | 处理 |
|---|---|---|
| 保存后提示不是合法 JSON | 路径只写了一个 `\`，或对象、数组最后一项带了逗号 | 路径写成 `\\`；删掉最后一个逗号 |
| 弹出来源校验失败 | 当前网页来源不是 `homarrUrl` 的 origin | 桌面端打开的地址必须与配置一致。现用地址是 `http://127.0.0.1:7575/boards/familyos`，来源是 `http://127.0.0.1:7575` |
| 提示不在白名单 | 卡片里的 `appId` 与配置键不一致 | 链接使用 `https://local.familyos/launch/<appId>` |
| 提示工作目录或路径不存在 | `cwd`、`path` 写错，或 `folder` / `file` 误加了 `cwd` | 按资源管理器中的真实路径改正；目录和文档不要写 `cwd` |
| 重载后配置没有变化 | 改的是另一份 `config.json` | 用托盘「打开配置目录」确认正在编辑的文件 |
