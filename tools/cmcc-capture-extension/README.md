# CMCC 授权捕获扩展（MVP）

## 作用

- 监听中国移动云盘网页请求中的 `Authorization` 请求头
- 回传到 **Movie 服务** 的 `POST /api/cmcc/capture-credential`（地址可配置）

## 安装（Edge/Chrome 开发者模式）

1. 打开扩展管理页（`edge://extensions` 或 `chrome://extensions`）
2. 打开“开发者模式”
3. 点击“加载已解压的扩展程序”
4. 选择目录：`tools/cmcc-capture-extension`

## 配置服务地址（本机 / 开发板）

1. 点击浏览器工具栏上的本扩展图标，打开 **选项页**（或：扩展详情 → “扩展程序选项”）
2. **根地址**：
   - Node 跑在你自己电脑上：`http://localhost:20500`
   - Node 跑在开发板 / 局域网另一台机器：`http://<那台机器的局域网 IP>:20500`  
     **不要**填你电脑上的 `localhost`，否则授权会发到本机而不是板子。
3. 若填非本机地址，浏览器会弹出 **授予站点访问权限**，请允许对应 `http://IP:端口/*`。

保存后，扩展会把捕获结果发到：`<根地址>/api/cmcc/capture-credential`。

## 使用

1. 确保 Movie 服务已启动，且防火墙放行对应端口（默认 `PORT` 见项目 `.env`）
2. 打开并登录中国移动云盘网页
3. 浏览文件列表/触发请求（扩展会自动抓取）
4. 在 **运行 Movie 的那台机器** 上打开（或从局域网访问）：`http://<服务IP>:20500/cmcc-auth-capture.html`
5. 点击“刷新授权状态”确认已捕获
6. 点击“一键启用监听”

## 说明

- 这是 MVP：仅抓取并回传 `Authorization`，`cloudId/rootFolderId` 尽力采集。
- 不会自动替你在 Alist 创建首次存储；首次挂载仍需在 Alist 里完成。
- 需要较新的 Chromium（支持 `optional_host_permissions`）；若加载扩展报错，可升级浏览器后再试。
