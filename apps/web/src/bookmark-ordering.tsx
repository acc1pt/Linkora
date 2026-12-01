import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import { Icon } from './components';
import type { RelativePosition } from './ordering';
import type { Page } from './types';

export async function fetchCompleteBookmarkOrder(params: URLSearchParams, getPage: (params: URLSearchParams) => Promise<Page>): Promise<Page> {
  const query = new URLSearchParams(params);
  query.set('pageSize', '100');
  query.set('page', '1');
  const first = await getPage(query);
  const items = [...first.items];
  for (let page = 2; items.length < first.total; page++) {
    query.set('page', String(page));
    const next = await getPage(query);
    if (!next.items.length || next.revision !== first.revision || next.total !== first.total) {
      throw new Error('书签内容在加载期间发生变化，请重新加载');
    }
    items.push(...next.items);
  }
  return { ...first, items };
}

type Target = { id: string; position: RelativePosition };
type DropTarget = Target & { axis: 'inline' | 'block' };
type Move = (id: string, target: Target) => void;
type Drag = { id: string; pointerId: number; x: number; y: number; key: string; move: Move };

export function useOrderDrag(key: string, enabled: boolean, move: Move) {
  const pending = useRef<Drag | null>(null);
  const [feedback, setFeedback] = useState<{ drag: Drag; target: DropTarget | null } | null>(null);
  useEffect(() => { pending.current = null; setFeedback(null); }, [key, enabled]);
  const active = enabled && feedback?.drag.key === key ? feedback : null;

  const targetAt = (event: PointerEvent<HTMLButtonElement>, drag: Drag): DropTarget | null => {
    if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 5) return null;
    const list = event.currentTarget.closest('[data-order-list]');
    const row = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-order-id]');
    const id = row?.dataset.orderId;
    if (!row || !list?.contains(row) || !id || id === drag.id) return null;
    const bounds = row.getBoundingClientRect();
    const style = getComputedStyle(list);
    const axis = style.getPropertyValue('--order-axis').trim() === 'inline' ? 'inline' : 'block';
    const before = axis === 'inline'
      ? (event.clientX < bounds.left + bounds.width / 2) !== (style.direction === 'rtl')
      : event.clientY < bounds.top + bounds.height / 2;
    return { id, position: before ? 'before' : 'after', axis };
  };

  const cancel = () => { pending.current = null; setFeedback(null); };

  return {
    rowProps: (id: string) => ({
      'data-order-id': enabled ? id : undefined,
      'data-dragging': active?.drag.id === id ? true : undefined,
      'data-drop': active?.target?.id === id ? active.target.position : undefined,
      'data-drop-axis': active?.target?.id === id ? active.target.axis : undefined,
    }),
    handleProps: (id: string) => ({
      onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
        if (!enabled || event.button !== 0 || pending.current) return;
        pending.current = { id, pointerId: event.pointerId, x: event.clientX, y: event.clientY, key, move };
        event.currentTarget.setPointerCapture(event.pointerId);
      },
      onPointerMove: (event: PointerEvent<HTMLButtonElement>) => {
        const drag = pending.current;
        if (!enabled || !drag || drag.pointerId !== event.pointerId || drag.key !== key) return;
        if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) >= 5) setFeedback({ drag, target: targetAt(event, drag) });
        else setFeedback(null);
      },
      onPointerUp: (event: PointerEvent<HTMLButtonElement>) => {
        const drag = pending.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        cancel();
        if (!enabled || drag.key !== key) return;
        const target = targetAt(event, drag);
        if (target) drag.move(drag.id, target);
      },
      onLostPointerCapture: cancel,
      onPointerCancel: cancel,
      onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
        if (event.key === 'Escape' && pending.current) {
          event.stopPropagation();
          cancel();
        }
      },
      onContextMenu: (event: MouseEvent<HTMLButtonElement>) => event.preventDefault(),
    }),
  };
}

export function OrderControls({ name, previous, next, disabled, handle, onMove }: {
  name: string; previous?: string; next?: string; disabled: boolean;
  handle: ReturnType<ReturnType<typeof useOrderDrag>['handleProps']>;
  onMove: (target: Target) => void;
}) {
  return <span className="order-controls">
    <button type="button" tabIndex={-1} className="order-handle" aria-label={`拖动 ${name}`} title="拖动调整顺序" disabled={disabled} {...handle}><Icon name="move" /></button>
    <button type="button" title="上移" aria-label={`上移 ${name}`} aria-disabled={disabled || !previous}
      onClick={() => { if (!disabled && previous) onMove({ id: previous, position: 'before' }); }}><Icon name="up" /></button>
    <button type="button" title="下移" aria-label={`下移 ${name}`} aria-disabled={disabled || !next}
      onClick={() => { if (!disabled && next) onMove({ id: next, position: 'after' }); }}><Icon name="down" /></button>
  </span>;
}
