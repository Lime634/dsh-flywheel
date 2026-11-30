# 贡献指南

## 环境

- Node **26**（`node:sqlite` / FTS5）
- 无外部运行时依赖；不要引入需要联网安装的包

## 跑测试

```bash
node test/run.mjs --all        # 全部（约 50 s）
node test/run.mjs m0           # 单套件；套件名见 test/run.mjs 的 SUITES
node test/run.mjs --list       # 列出所有套件
```

改动必须让 `--all` 保持全绿。新增行为请附测试，golden 数据放 `test/golden/`。

## 代码约定

- Host 侧纯 ESM，无 TypeScript；确定性优先，禁止在采集/召回路径上调用模型
- 所有对外暴露的面板字段、命令、schema 变更，同步更新 `docs/panel-data.md` 或 `docs/ARCHITECTURE.md`
- 不要提交本地数据产物：`BRIEF.md`、`*.db`、`notes.md`、`settings.json`、`.flywheel-*/`、`.dsh-handoff/`
- 隐私红线见 `docs/privacy.md`：原始事件只存指针，不存正文

## 提交信息

采用 [Conventional Commits](https://www.conventionalcommits.org/)：

```
feat: 新增 …
fix: 修复 …
docs: 文档 …
test: 测试 …
refactor: 重构 …
chore: 杂项
```

## 文档

文档按 [Diátaxis](https://diataxis.fr/) 分类，新增文档请先看 `docs/README.md` 的索引，避免堆在仓库根目录。
