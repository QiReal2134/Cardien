import { computed, shallowReactive } from 'vue';
import type { Edit } from './markdown-edit';

export interface Snapshot extends Edit {
  field: 'title' | 'body';
  title: string;
  scrollTop: number;
}

interface Change {
  before: Snapshot;
  after: Snapshot;
  type: string;
  time: number;
}

/** One bounded, in-memory history for typing, formatting and whole-document imports. */
export function useEditorHistory(title: string, text: string) {
  const past = shallowReactive<Change[]>([]);
  const future = shallowReactive<Change[]>([]);
  let previous: Snapshot = { title, text, field: 'body', start: 0, end: 0, scrollTop: 0 };
  let pending: Snapshot | undefined;

  function capture(before: Snapshot) {
    pending = before;
  }

  function record(after: Snapshot, type = '', before = pending ?? previous) {
    pending = undefined;
    previous = after;
    if (before.text === after.text && before.title === after.title) return;
    const time = Date.now();
    const last = past.at(-1);
    const merge = !future.length && last && last.type === type && time - last.time < 900 &&
      ['insertText', 'deleteContentBackward', 'deleteContentForward'].includes(type) &&
      before.field === last.after.field && before.start === before.end &&
      before.start === last.after.end && last.after.start === last.after.end;
    if (merge) {
      last.after = after;
      last.time = time;
    } else {
      past.push({ before, after, type, time });
      if (past.length > 100) past.shift();
    }
    future.length = 0;
  }

  function step(redo: boolean) {
    pending = undefined;
    const change = (redo ? future : past).pop();
    if (!change) return;
    (redo ? past : future).push(change);
    previous = redo ? change.after : change.before;
    return previous;
  }

  return {
    capture, record, step,
    canUndo: computed(() => past.length > 0),
    canRedo: computed(() => future.length > 0),
  };
}
