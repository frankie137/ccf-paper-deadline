# PaperDDL · 个人学术截稿与评级看板

面向中国国内评价体系（**CCF 第七版 2026 ∪ 清华 TH-CPL 2019 自动取高**）的个人学术会议截稿与期刊查询静态网页，支持 GitHub Actions **每日自动同步 `ccfddl/ccf-deadlines`**，桌面端与手机端自适应，支持星标收藏与一键导入 / 订阅 iCloud 日历。

## 核心特性

- **双体系自动取高**：默认按 `max(CCF 第七版, 清华 2019)` 计算综合评级（`A / B / C`），并在每张卡片清晰标出各自来源与拉升标记（如 `CCF B · 清华 A↑`），也可一键切换为「仅 CCF 七版」或「仅清华 2019」。
- **细分方向标签**：把大类拆分为 `音频/语音`、`多模态`、`NLP`、`CV`、`ML`、`AI 综合` 以及全部 CS 10 大类，并补充收录了 **ASRU / WASPAA / ISMIR / DCASE / Odyssey / IEEE JSTSP** 等音频垂直会议与期刊。
- **会议 + 期刊一体**：会议支持实时倒计时（北京时间 / 本地 / AoE）、摘要/Rebuttal/通知时间线与历史录用率；期刊展示 CCF/清华等级、影响因子（IF）、JCR 与中科院分区。
- **一键 iCloud / Apple 日历**：
  - 单个会议点击「日历」下载 `.ics`（自带提前 7 天 & 提前 1 天提醒），iPhone / Mac 打开即导入 Apple 日历；
  - 顶栏「iCloud 日历」支持导出全部星标会议 `.ics`，以及 `webcal://` 每日自动更新订阅源（`calendars/audio-ai.ics` 与 `calendars/all.ics`）。
- **星标收藏与个人笔记**：星标、星标置顶、单条会议/期刊个人笔记均保存在本地，支持 JSON 备份导入导出（方便电脑 ↔ 手机同步）。

## 部署到 GitHub Pages（3 步完成）

1. 在 GitHub 新建一个仓库，将本项目推送到 `main` 分支：
   ```bash
   git add .
   git commit -m "Initial commit: PaperDDL personal site"
   git remote add origin https://github.com/<你的用户名>/<仓库名>.git
   git push -u origin main
   ```
2. 打开仓库的 **Settings → Pages → Build and deployment → Source**，选择 **GitHub Actions**。
3. 前往 **Actions** 标签页查看 `Sync Deadlines & Deploy GitHub Pages` 运行完成后即可访问。之后每天北京时间 `10:30` 会自动从 `ccfddl` 同步最新截稿日期并重新部署。

## 本地预览与自定义

- **手动同步最新数据**：`python3 scripts/sync_data.py`（仅需 Python 3 标准库，无需安装任何依赖）
- **本地预览**：`python3 -m http.server 8080`，浏览器打开 `http://localhost:8080`
- **自定义新增会议/备注/标签**：直接编辑 `data/custom_venues.json`，推送后自动生效。
