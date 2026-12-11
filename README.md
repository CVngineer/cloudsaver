# CloudSaver（基于 v0.2.5 重度重构版）& 飞牛 fnOS 观影三件套联动中心

本项目基于开源项目 [jiangrui1994/CloudSaver](https://github.com/jiangrui1994/CloudSaver) `v0.2.5` 版本进行**重度重构与功能扩展**，同时作为 **NAS / 飞牛 fnOS 观影自动化三件套**（[PanSou](https://github.com/CVngineer/pansou) × **CloudSaver** × [TaoSync](https://github.com/CVngineer/taosync)）的主入口仓库，提供完整的离线镜像、一键联动 `docker-compose.yml` 编排与全链路配置手册。

> **必读完整部署文档**：[docs/观影三件套配置与部署手册.md](./docs/观影三件套配置与部署手册.md)

---

## 一、观影三件套全链路架构

```text
用户在 CloudSaver 搜索影视关键词 / 浏览热门榜单
  └─ CloudSaver 请求本地 PanSou 的公开 /api/search
       └─ PanSou 根据后台管理员启用的来源白名单，调用 gying 等插件检索网盘/磁力资源

用户在 CloudSaver 选择资源转存至夸克网盘（或由夸克订阅追新自动转存 / 磁力种子离线下载）
  └─（“资源保存后执行”自定义 HTTP 动作，或“订阅新增后的内置联动”）发送 HTTP POST
       └─ TaoSync 专用 Webhook（/svr/noAuth/webhook/sync）：校验 Bearer Token、启用开关与 Job 白名单
            └─ 启动预先配置的 TaoSync 同步作业
                 └─ OpenList / AList 中的夸克来源目录 → 自动同步落盘至 NAS 媒体库目录
```

| 组件仓库 | 定位与版本说明 | 离线镜像 Release 下载 | 默认端口 |
|---|---|---|---:|
| **[CVngineer/cloudsaver](https://github.com/CVngineer/cloudsaver)** | 基于开源 `v0.2.5` 重度重构：PanSou 本地搜索整合、夸克订阅追新、自定义 HTTP 动作、内置 TaoSync 联动、夸克磁力/种子离线下载、多源榜单与海报匹配 | [`cloudsaver-fnos-linux-amd64.tar`](https://github.com/CVngineer/cloudsaver/releases) | `8008` |
| **[CVngineer/pansou](https://github.com/CVngineer/pansou)** | 轻度二改定制版：内置 `/admin` 后台、Gying 账号托管、搜索来源白名单管控与定制 Vue 搜索前端 | [`pansou-flynas-custom-2026.11.14-amd64.tar`](https://github.com/CVngineer/pansou/releases) | `8088`（容器 `80`） |
| **[CVngineer/taosync](https://github.com/CVngineer/taosync)** | 轻度二改定制版：新增受控 Webhook 自动触发接口、独立 Bearer Token 鉴权、Job 白名单与「自动触发」管理 UI | [`taosync-fnos-amd64.tar`](https://github.com/CVngineer/taosync/releases) | `8023` |

---

## 二、CloudSaver 重度重构核心亮点（相对原版 v0.2.5）

1. **PanSou 原生本地搜索深度整合**
   - 新增 `PansouService` 与 `/api/pansou/search`、`/api/pansou/check-links`（批量分享链接有效性检测）、`/api/pansou/health`，无需在 CloudSaver 中暴露任何 Gying 账号密码或 Cookie。
2. **自动化中心：夸克分享订阅追新 & 自定义动作引擎**
   - **订阅追新（`SubscriptionService`）**：支持对夸克分享链接配置监控目录、追新策略、内容预览、多源搜索补充，并在**检测到新增文件并成功转存后**原生触发指定 **TaoSync 作业 ID**。
   - **自定义 HTTP 动作（`ActionService`）**：支持“资源保存后执行”等触发条件、上下文变量渲染、延迟触发与动作执行日志审计，手动转存即可自动通知外部 TaoSync 或 n8n。
3. **夸克离线下载与 `.torrent` 种子直接导入**
   - 新增磁力链接解析、最大 4 MiB `.torrent` 种子文件直接上传解析（`/api/quark/offline/torrent/import`）、夸克离线任务队列创建与状态轮询（`QuarkOfflineService` / `QuarkOfflineJobService`）。
4. **多源影视榜单与 TMDB 智能海报补全**
   - 新增 `/api/media-rankings/*` 多榜单聚合目录与 `posterMatching` 海报智能匹配补全，支持个人网盘 Cookie 与全局公共网盘 Cookie 分级回退，敏感配置在 UI 层自动 `********` 遮罩保护。
5. **飞牛 fnOS / 容器化稳定性增强**
   - 默认 `Asia/Shanghai` 时区对齐（消除订阅定时偏差），本仓库 [`backend/`](./backend) 目录同步开源完整的重构后端 TypeScript 源码与自动化测试集（[`backend/tests/`](./backend/tests)）。

---

## 三、三件套快速上手（Docker 离线镜像一键编排）

### 1. 下载三个离线镜像归档并导入

分别从三个仓库的 Releases 页面下载 `linux/amd64` 镜像包并执行 `docker load`：

```bash
docker load -i pansou-flynas-custom-2026.11.14-amd64.tar
docker load -i cloudsaver-fnos-linux-amd64.tar
docker load -i taosync-fnos-amd64.tar
```

> **本仓库 CloudSaver 镜像校验信息**：
> - 文件名：`cloudsaver-fnos-linux-amd64.tar`
> - 镜像标签：`cloudsaver:fnos-20261114-r5`（含别名 `cloudsaver:fnos`）
> - SHA256：`64a0279f5ed997d446fecbfa73518b02d62ab238331e49b1957ad3d4b1e1773b`

### 2. 初始化 CloudSaver 密钥配置文件（重要！）

首次启动前，先创建持久化目录并生成属于您自己的高强度随机 `JWT_SECRET`：

```bash
mkdir -p data/pansou data/cloudsaver/data data/cloudsaver/config data/taosync
cp .env.example data/cloudsaver/config/env
```

编辑 `data/cloudsaver/config/env`，将 `JWT_SECRET` 替换为随机长字符串（例如用 `openssl rand -hex 32` 生成）。
> **安全警告**：`JWT_SECRET` 用于登录鉴权与数据库敏感字段保护，生成后请长期固定并随 `data/` 一同备份，**切勿在已有数据库的情况下随意更换**。

### 3. 启动三件套服务

```bash
docker compose up -d
```

- 若只需单独运行 CloudSaver，可使用 `docker compose -f docker-compose.standalone.yml up -d`。
- 默认首次注册码：管理员注册码 `230713`，普通用户注册码 `9527`。**首次注册管理员并登录后，请立即在后台「设置 → 项目配置」中修改默认注册码并使用强密码！**

### 4. 完成三件套串联配置

按照 **[《观影三件套配置与部署手册》](./docs/观影三件套配置与部署手册.md)** 依次完成：
1. **PanSou**（`:8088/admin`）：读取一次性初始化令牌 → 绑定 Gying 账号 → 启用 `gying` 搜索来源；
2. **TaoSync**（`:8023`）：配置 OpenList/AList 源引擎与 NAS 本地目标目录 → 创建「仅手动」同步作业 → 在「自动触发」页面勾选作业白名单并生成 **Webhook Bearer Token**；
3. **CloudSaver**（`:8008`）：填入夸克/115 Cookie → 接入 PanSou 地址（同一 Compose 网络下直填 `http://pansou:80`）→ 填入 TaoSync 地址（`http://taosync:8023`）与 Webhook Token → 配置订阅追新联动或转存后自定义 HTTP 动作。

---

## 四、目录结构说明

```text
.
├── backend/                        # 重度重构后的 CloudSaver 后端 TypeScript 源码与单元测试
│   ├── src/                        # 控制器、服务层（PanSou/订阅/动作/夸克离线/榜单等）、模型与路由
│   ├── scripts/                    # 离线下载与榜单验收探测脚本
│   └── tests/                      # 后端模块自动化测试集
├── docker/                         # 容器内 Nginx 反代配置与启动入口脚本
├── docs/
│   └── 观影三件套配置与部署手册.md   # 全链路部署、联动配置、扫描调优与故障排查完整指南
├── .env.example                    # CloudSaver 环境变量安全模板
├── docker-compose.yml              # 观影三件套（PanSou + CloudSaver + TaoSync）一键联动编排
└── docker-compose.standalone.yml   # CloudSaver 单服务独立部署编排
```

---

## 五、开源协议与致谢

- 上游原项目：[jiangrui1994/CloudSaver](https://github.com/jiangrui1994/CloudSaver)（基于 `v0.2.5` 重构）
- 联动生态项目：[fish2018/pansou](https://github.com/fish2018/pansou)、[dr34m-cn/taosync](https://github.com/dr34m-cn/taosync)
- 开源许可证：**[MIT License](./LICENSE)**
