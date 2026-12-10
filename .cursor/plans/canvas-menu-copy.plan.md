---
name: Canvas menu copy
overview: 左栏分支右键菜单补上真实 git 子命令简称，并移除两处过时提示文案。
todos:
  - id: menu-git-words
    content: 右键菜单每项后面加真实 git 子命令简称
    status: completed
  - id: drop-quick-hint
    content: 移除「分支级操作在左栏右键里；这里只有全仓的 Fetch」
    status: completed
  - id: drop-log-empty
    content: 移除执行记录整块空态文案
    status: completed
isProject: false
---

# 右键菜单加指令，删两句文案

代码在 [packages/web/src/views/DragBoardView.vue](../packages/web/src/views/DragBoardView.vue)。

## 1. 右键菜单加 git 子命令

菜单项现在是纯中文（3067-3087 行），补上真实执行的子命令做对照。按实际跑的命令写，不是按中文意译：

当前分支：

- 拉取 → `pull`
- 推送 → `push`
- 抓取 → `fetch --prune`

远程分支：

- 检出为本地分支 → `switch -c`
- 合并到当前分支 → `merge`
- 抓取 → `fetch --prune`
- 拉取到本地分支 → `pull`

本地分支：

- 检出（设为当前）→ `switch`
- 合并到当前分支 → `merge`
- 推送 → `push`
- 拉取 → `pull`
- 抓取 → `fetch --prune`
- 打标签… → `tag`
- 删除 → `branch -d`
- 强制删除 → `branch -D`

注意「检出」在代码里执行的是 `git switch`（见 `enqueueDirect` 里 `command: git switch ${name}`），所以写 `switch` 而不是 `checkout`；「检出为本地分支」是 `git switch -c`。

排版：中文在左，英文用等宽小字靠右对齐，颜色用 `--gc-text-3`。菜单宽度 168px 放不下，改到约 200px（`.card-menu`）。

## 2. 移除顶部提示

2584 行整句 `<span class="hint-inline">分支级操作在左栏右键里；这里只有全仓的 Fetch</span>` 删掉；它前面 2583 行那条 `<span class="sep" />` 一并删掉，否则会多出一条悬空分隔线。

`.hint-inline` 样式如果别处没再用，也一起删。

## 3. 移除执行记录的空态文案

3007 行「还没有执行过任何操作。连线进队列后点「执行全部」，执行过的会出现在这里，可以撤。」删掉。

删后要注意：这里原本是 `v-if="nodes.length"` / `v-else` 两个模板分支。只删前一句会让 `v-if` 分支空着，应改成只保留 `v-else` 那句（「从左侧拖一张分支卡进场…」），即整块退化成单个 `v-if="!nodes.length"` 的提示。

## 验证

- 右键三种分支（当前 / 远程 / 本地），每项都能看到中文 + 英文子命令，右对齐不换行
- 顶部工具条不再出现那句提示，也没有多余分隔线
- 画布上有卡片但没执行过操作时，右下角不再出现那句空态文案
- `pnpm --filter @shaohui_jin/git-cockpit-web typecheck` 通过
