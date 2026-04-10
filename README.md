# Movie AI Search Demo

一个可运行的 Web 对话页面，支持：

1. 用户自然语言输入（提问方式可变，不靠硬编码匹配）。
2. 由模型判断 `prompt_chain` 或 `agent` 路由。
3. 通过 agent 执行全网检索并汇总链接（当前仅返回候选链接，不执行下载）。

## 启动

1. 复制环境变量：

```bash
cp .env.example .env
```

2. 配置 `.env` 中的 `ARK_API_KEY`。
3. 启动：

```bash
npm start
```

4. 访问 `http://localhost:3000`。

## 接口

### POST `/api/chat`

请求：

```json
{
  "message": "帮我找《大都会》1927 的合法资源"
}
```

响应会返回：

- `workflow`: 模型路由结果（`prompt_chain` / `agent`）
- `routeReason`: 路由原因
- `data.searchQueries`: 改写后的搜索词
- `data.results`: 汇总后的候选链接列表（含标题、url、来源 query、得分）

## 说明

- 已按你要求接入 `doubao-seed-1-6-251015` 的 Responses API 调用结构。
- 当前版本仅做“链接搜集与返回”验证，下载能力预留后续接入。
- 为合规起见，返回目标限定为合法/可授权/公版资源线索。

## Alist 直链与 A 方案（目录轮询自动检测）

### 重要概念

- **Alist 不是分享链接解析器**：它只能处理你在 Alist 内已挂载、且你有权限访问的路径（`/挂载名/.../文件`）。
- 如果用户拿到的是第三方网盘分享链接（如移动云盘分享页），建议流程是：**用户手动转存到自己的网盘 → Alist 可见 → 再由本服务自动检测并触发下载**。

### 常用接口

- **GET** `/api/alist/mounts`
  - 列出 Alist 根目录下的挂载点（通常每个网盘会对应一个一级目录，如 `/移动云盘`、`/夸克`）。
- **POST** `/api/alist/list`
  - 列目录：`{ "path": "/移动云盘/收件箱", "page": 1, "perPage": 200 }`
- **POST** `/api/alist/resolve`
  - 文件 path → `raw_url`（直链）：`{ "path": "/移动云盘/收件箱/xxx.mkv" }`

### Watcher（A 方案）接口

- **POST** `/api/watcher/start`
  - 启动目录轮询监听：

```json
{
  "path": "/移动云盘/收件箱",
  "intervalMs": 5000,
  "name": "cmcc-inbox",
  "downloadMode": "aria2",
  "aria2Options": { "dir": "D:/Downloads" }
}
```

- **GET** `/api/watcher/status?limit=50`
  - 查看 watcher 与最近任务（jobs）。
- **POST** `/api/watcher/stop`：`{ "id": "w1" }`
- **POST** `/api/watcher/delete`：`{ "id": "w1" }`

### aria2（可选）

若要 watcher 自动投递下载，请在 `.env` 配置：

- `ARIA2_RPC_URL`：例如 `http://127.0.0.1:6800/jsonrpc`
- `ARIA2_RPC_SECRET`：若 aria2 启用了 secret

未配置 aria2 时，watcher 仍会生成 `raw_url`，并把任务标记为 `ready`（你可以手动下载或后续再接下载器）。
