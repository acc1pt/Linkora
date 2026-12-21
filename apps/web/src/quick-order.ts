import { moveItem, type RelativePosition } from './ordering';
import type { Bookmark } from './types';

/** 已排序的 id 优先，未记录的保持服务端顺序（Array#sort 稳定）。 */
export function arrangeQuick(books: Bookmark[], order: string[]): Bookmark[] {
  if (!order.length) return books;
  const rank = new Map(order.map((id, index) => [id, index]));
  return [...books].sort((a, b) => (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER));
}

/** 计算移动后的完整顺序，写入 preferences.quickOrder（随账号保存在数据库）。 */
export function moveQuick(books: Bookmark[], order: string[], id: string, targetId: string, position: RelativePosition): string[] {
  return moveItem(arrangeQuick(books, order), id, targetId, position).map(book => book.id);
}
