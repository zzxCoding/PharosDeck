import { onBeforeUnmount } from 'vue';

// 仅在细指针设备上绘制当前卡片的局部边缘光，指针移动不触发 Vue 重渲染。
export function useCardPointer() {
  const enabled = window.matchMedia('(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)');
  let frame = 0;
  onBeforeUnmount(() => cancelAnimationFrame(frame));

  return (event: PointerEvent) => {
    if (!enabled.matches || event.pointerType === 'touch' || !(event.target instanceof Element)) return;
    const card = event.target.closest<HTMLElement>(
      '.sop-card, .mcp-market-card, .kpi-card, .admin-overview-card',
    );
    if (!card) return;
    const { clientX, clientY } = event;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (!card.isConnected || !card.matches(':hover')) return;
      const rect = card.getBoundingClientRect();
      card.style.setProperty('--edge-x', Math.round(clientX - rect.left) + 'px');
      card.style.setProperty('--edge-y', Math.round(clientY - rect.top) + 'px');
    });
  };
}
