# 清空画布移位 + 右键框选

代码在 [DragBoardView.vue](../packages/web/src/views/DragBoardView.vue)。

## 1. 清空画布移到画布区内

现在挂在顶栏 `.bar-right`（2584-2588 行），两个模式都显示。但它是画布专属操作，工作区模式点了没有任何可见效果。

移到画布区卡片头：

```2800:2803:packages/web/src/views/DragBoardView.vue
          <div class="canvas-head">
            <b>操作画布</b>
            <span class="muted">怎么用：① 左栏把分支拖进来 ② 按住卡片右缘的圆点，拖到另一张卡上松手</span>
          </div>
```

在 `.canvas-head` 末尾加一个右浮动的「清空画布」按钮，`margin-left: auto`。顶栏那条删掉。

「重新读取」留在顶栏：它刷新的是仓库数据，两个模式都用得上。

## 2. 框选改右键，左键回归单选/拖拽

现在的实现是「左键按住 280ms 进框选」，用一个 `longPressTimer` 和 `MARQUEE_MIN` 位移判定跟原生拖拽抢手势。这套逻辑本身就是 bug 来源（时序竞争、状态残留），改右键可以整块删掉。

### 交互约定

| 手势         | 行为                                   |
| ------------ | -------------------------------------- |
| 左键单击行   | 只选中这一行（替换当前选择）           |
| 左键拖行     | 拖这条文件；若它已在选中集里，整批移动 |
| 左键点复选框 | 累加/移除（保持现状）                  |
| **右键拖拽** | 在投放区内拉框多选                     |
| 右键单击     | 不弹浏览器菜单                         |

### 改法

`onZonePointerDown` 只处理右键：

```ts
function onZonePointerDown(ev: PointerEvent, staged: boolean, zoneEl: unknown): void {
  if (ev.button !== 2) return; // 只认右键
  // 其余照旧：记起点、加 pointermove/pointerup 监听
  // 但不需要长按计时器，直接 active = true
}
```

删除：`LONG_PRESS_MS`、`longPressTimer`、`clearLongPress`、以及 `onZonePointerMove` 里「未 active 就移动则作废」的分支。`MARQUEE_MIN` 保留，用于区分「右键单击」（不改选择）与「右键拖拽」。

投放区加 `@contextmenu.prevent`，否则右键松手会弹浏览器菜单。

### 左键单选

行上加 `@click`：

```vue
<div class="file-row" @click="pickOnly(f.path)">
```

```ts
/** 左键单击：只选这一条；已经是唯一选中时不重复处理 */
function pickOnly(path: string): void {
  if (pickedFiles.value.length === 1 && pickedFiles.value[0] === path) return;
  pickedFiles.value = [path];
}
```

复选框的 `@click.stop` 已经存在，不会冒泡到行上，累加选择不受影响。

拖拽不受影响：原生 `dragstart` 在位移后触发，早于 `click`，拖完不会误触单选。

### 提示文案

两处 `drop-hint` 改成说明新交互：

- 暂存区：`拖文件到这里暂存；右键拖拽可框选`
- 更改区空态保持「工作区干净」

## 3. 顺带修一处

`clearBoard` 里 `sessionStorage.removeItem(storeKey())` 之后，`watch([nodes, ops], saveBoard)` 会立刻再把空画布写回去，那行 remove 实际无效。改成不依赖 remove：写入时若 `nodes` 和 `ops` 都为空就 `removeItem`，否则 `setItem`。

## 验证

- 顶栏只剩「重新读取」；画布区头部出现「清空画布」，工作区模式下看不到它
- 左键单击任意文件行 → 只选中该行
- 左键拖行 → 正常拖拽，不触发框选
- 右键在投放区拖拽 → 拉出方框，命中行被选中；松手不弹浏览器菜单
- 右键单击不动 → 不改选择
- 复选框累加选择仍正常
- `pnpm --filter @shaohui_jin/git-cockpit-web typecheck` 通过
