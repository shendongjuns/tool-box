import { create } from "zustand";

/**
 * 工具标签。
 *
 * 为什么需要：路由切换时 <ToolRunner> 会卸载重挂，
 * 组件里的输入内容、选中项、滚动位置全部丢失。
 * 用户切走再切回来，等于重来一次。
 *
 * 解法与服务器标签一致：把所有打开过的工具**常驻挂载**，
 * 只用 CSS 隐藏非活动的那些。这样组件实例与 DOM 都还在，
 * 状态自然保留。
 *
 * 「初步不允许多开」：同一个工具只保留一个标签，
 * 再次打开时只切换而不新建。
 *
 * **不做持久化**：标签只活在当前会话里。
 * 重新打开应用时从空开始 —— 恢复上一次的标签列表
 * 反而会让人困惑（"我没打开这些啊"）。
 */

export interface ToolTab {
  /** 工具 id，同时作为标签唯一键 */
  toolId: string;
  /** 显示名（来自工具目录） */
  name: string;
  /** 最近一次激活时间，用于排序 */
  lastActiveAt: number;
  /**
   * 标签已关闭，但面板仍常驻挂载。
   *
   * 关标签只应关掉「入口」，不该把工具实例一起销毁 ——
   * API 客户端的响应预览、编辑中的内容都在组件 state 里，
   * 卸载就再也找不回来（用户表现为「关闭标签后无法预览」）。
   */
  closed?: boolean;
}

interface ToolTabsState {
  tabs: ToolTab[];
  activeId: string | null;

  /** 打开（或切换到）某个工具 */
  open: (toolId: string, name: string) => void;
  /** 关闭某个工具标签 */
  close: (toolId: string) => void;
  /** 关闭除自己外的所有标签 */
  closeOthers: (toolId: string) => void;
  /** 直接设置活动标签（导航切换时用） */
  setActive: (toolId: string | null) => void;
}

/** 标签数量上限。打开太多会占用大量内存（每个工具都是常驻 DOM）。 */
const MAX_TABS = 8;

export const useToolTabs = create<ToolTabsState>()((set) => ({
  tabs: [],
  activeId: null,

  open: (toolId, name) =>
    set((state) => {
      const existing = state.tabs.find((tab) => tab.toolId === toolId);

      if (existing) {
        // 已打开：只切换并更新活跃时间。
        // 若之前是关闭状态，这里重新打开同一个实例，state 全部保留。
        return {
          activeId: toolId,
          tabs: state.tabs.map((tab) =>
            tab.toolId === toolId ? { ...tab, closed: false, lastActiveAt: Date.now() } : tab,
          ),
        };
      }

      const next: ToolTab = { toolId, name, lastActiveAt: Date.now() };
      // 超出上限时优先挤掉已关闭的面板（它们的 state 本来就不必保留），
      // 全是在用的才退回到挤掉最久未用的那个。
      let trimmed = state.tabs;
      if (state.tabs.length >= MAX_TABS) {
        const closed = state.tabs.filter((tab) => tab.closed);
        const victim =
          closed[0] ?? [...state.tabs].sort((a, b) => a.lastActiveAt - b.lastActiveAt)[0];
        trimmed = state.tabs.filter((tab) => tab.toolId !== victim?.toolId);
      }

      return { tabs: [...trimmed, next], activeId: toolId };
    }),

  close: (toolId) =>
    set((state) => {
      // 只标记关闭，不从数组里删掉 —— 面板保持挂载，组件 state（响应预览、
      // 输入内容、滚动位置）不丢。标签栏只渲染未关闭的项。
      const tabs = state.tabs.map((tab) =>
        tab.toolId === toolId ? { ...tab, closed: true } : tab,
      );
      const visible = tabs.filter((tab) => !tab.closed);
      // 关掉当前标签时，活动项转到最后一个可见标签
      const activeId =
        state.activeId === toolId ? (visible[visible.length - 1]?.toolId ?? null) : state.activeId;
      return { tabs, activeId };
    }),

  closeOthers: (toolId) =>
    set((state) => ({
      tabs: state.tabs.map((tab) => ({ ...tab, closed: tab.toolId !== toolId })),
      activeId: toolId,
    })),

  setActive: (toolId) => set({ activeId: toolId }),
}));
