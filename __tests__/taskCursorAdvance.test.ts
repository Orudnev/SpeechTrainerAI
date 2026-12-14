jest.mock('../src/db/settings', () => {
  let mockTaskList: any[] = [];
  let mockQueueTail: Promise<unknown> = Promise.resolve();
  return {
    getAppSettingValue: jest.fn((key: string) => key === 'taskList' ? mockTaskList : 'Task'),
    setAppSettingValue: jest.fn((key: string, value: any) => {
      if (key === 'taskList') mockTaskList = value;
    }),
    publishTaskList: jest.fn((value: any[]) => { mockTaskList = value; }),
    runTaskTrainingCommand: jest.fn((_command: string, execute: (context: unknown) => unknown) => {
      const result = mockQueueTail.then(() => execute({}));
      mockQueueTail = result.then(() => undefined, () => undefined);
      return result;
    }),
  };
});
jest.mock('../src/db/speechDb', () => ({MSS: jest.fn()}));
jest.mock('../src/helpers/buildResultUpdate', () => ({minItemInterval: 0}));

import {getAppSettingValue, publishTaskList, setAppSettingValue} from '../src/db/settings';
import {
  advanceTaskCursorIfActive,
  CursorTransitionOutcomeUnknownError,
  getItemUid,
  getNextTaskCursor,
  getTaskItemIndex,
  LearnTask,
} from '../src/helpers/getNextItemUid';

const task: LearnTask = {
  name: 'Task', selectedTopics: [], plannedDayItemCount: 2, maxFreshItemCount: 2,
  itemUids: ['first', 'second'], indf: 0, indr: 0,
};
let taskList: LearnTask[];
const flushQueue = () => new Promise<void>(resolve => setImmediate(resolve));

describe('task cursor advancement', () => {
  beforeEach(() => {
    taskList = [{...task}];
    (getAppSettingValue as jest.Mock).mockImplementation((key: string) => {
      if (key === 'taskList') return taskList;
      throw new Error(`Unexpected setting: ${key}`);
    });
    (setAppSettingValue as jest.Mock).mockImplementation((key: string, value: LearnTask[]) => {
      if (key === 'taskList') taskList = value;
    });
    (publishTaskList as jest.Mock).mockImplementation((value: LearnTask[]) => { taskList = value; });
    jest.clearAllMocks();
  });

  test('cancellation before transition has no cursor or persistence side effect', async () => {
    let persistCalls = 0;
    const activeTask = taskList[0];

    const advancing = advanceTaskCursorIfActive(
      activeTask, false, () => true,
      async () => { persistCalls += 1; return true; },
      jest.fn(),
    );

    await expect(advancing).resolves.toBeNull();
    expect(activeTask.indf).toBe(0);
    expect(persistCalls).toBe(0);
    expect(setAppSettingValue).not.toHaveBeenCalled();
  });

  test('cancellation during asynchronous persistence leaves the live cursor unchanged', async () => {
    let cancelled = false;
    let persistedCursor: number | null = null;
    let resolveSave!: (saved: boolean) => void;
    const save = new Promise<boolean>(resolve => { resolveSave = resolve; });
    const activeTask = taskList[0];

    const advancing = advanceTaskCursorIfActive(
      activeTask,
      false,
      () => cancelled,
      async (projected, isCancelled) => {
        expect(projected[0].indf).toBe(1);
        await save;
        if (isCancelled()) return false;
        persistedCursor = projected[0].indf;
        return true;
      },
      jest.fn(),
    );
    expect(activeTask.indf).toBe(0);

    cancelled = true;
    resolveSave(true);

    await expect(advancing).resolves.toBeNull();
    expect(activeTask.indf).toBe(0);
    expect(persistedCursor).toBeNull();
    expect(setAppSettingValue).not.toHaveBeenCalled();
  });

  test('cancellation after persistence reports an unresolved transition without committing in memory', async () => {
    let cancelled = false;
    let persistedCursor: number | null = null;
    const activeTask = taskList[0];

    const advancing = advanceTaskCursorIfActive(
      activeTask,
      false,
      () => cancelled,
      async projected => {
        persistedCursor = projected[0].indf;
        cancelled = true;
        return true;
      },
      jest.fn(),
    );

    await expect(advancing).rejects.toBeInstanceOf(CursorTransitionOutcomeUnknownError);
    expect(persistedCursor).toBe(1);
    expect(activeTask.indf).toBe(0);
    expect(setAppSettingValue).not.toHaveBeenCalled();
  });

  test('selected-task lookup is read-only and next cursor calculation is separate', () => {
    (getAppSettingValue as jest.Mock).mockImplementation((key: string) => {
      if (key === 'taskList') return taskList;
      if (key === 'selectedTaskName') return 'Task';
      throw new Error(`Unexpected setting: ${key}`);
    });
    const activeTask = taskList[0];

    const selectedTask = getItemUid();

    expect(selectedTask).toEqual(activeTask);
    expect(getNextTaskCursor(selectedTask, false)).toBe(1);
    expect(taskList[0].indf).toBe(0);
    expect(setAppSettingValue).not.toHaveBeenCalled();
  });

  test('successful advancement commits and persists exactly one cursor step', async () => {
    const activeTask = taskList[0];
    let persistedCursor: number | null = null;
    const result = await advanceTaskCursorIfActive(
      activeTask,
      false,
      () => false,
      async projected => { persistedCursor = projected[0].indf; return true; },
      jest.fn(),
    );

    expect(result).toEqual({...activeTask, indf: 1});
    expect(taskList[0].indf).toBe(1);
    expect(persistedCursor).toBe(1);
    expect(publishTaskList).toHaveBeenCalledTimes(1);
  });

  test('persistence failure propagates and leaves the in-memory cursor unchanged', async () => {
    const activeTask = taskList[0];
    const saveError = new Error('settings database unavailable');
    const reportError = jest.fn();
    const advancing = advanceTaskCursorIfActive(
      activeTask,
      false,
      () => false,
      async () => { throw saveError; },
      reportError,
    );

    await expect(advancing).rejects.toMatchObject({
      name: 'CursorTransitionOutcomeUnknownError', originalError: saveError,
    });
    expect(taskList[0].indf).toBe(0);
    expect(reportError).toHaveBeenCalledWith(saveError);
  });

  test('advancement from the last item wraps to index zero', async () => {
    const activeTask = taskList[0];
    activeTask.indf = 1;
    expect(getNextTaskCursor(activeTask, false)).toBe(0);

    await advanceTaskCursorIfActive(
      activeTask,
      false,
      () => false,
      async projected => { expect(projected[0].indf).toBe(0); return true; },
      jest.fn(),
    );

    expect(taskList[0].indf).toBe(0);
  });

  test('a missing next phrase is reported as absent while preserving the cursor transition', async () => {
    const activeTask = taskList[0];
    expect(getTaskItemIndex([], activeTask, false)).toBe(-1);

    await advanceTaskCursorIfActive(
      activeTask,
      false,
      () => false,
      async () => true,
      jest.fn(),
    );

    expect(taskList[0].indf).toBe(1);
    expect(getTaskItemIndex([], activeTask, false)).toBe(-1);
  });

  test('concurrent transitions execute in FIFO order after each persisted cursor', async () => {
    const activeTask = taskList[0];
    const pendingSaves: Array<(saved: boolean) => void> = [];
    const persist = (projected: LearnTask[]) => new Promise<boolean>(resolve => {
      expect(projected[0].indf).toBe(pendingSaves.length === 0 ? 1 : 0);
      pendingSaves.push(resolve);
    });
    const first = advanceTaskCursorIfActive(activeTask, false, () => false, persist, jest.fn());
    const second = advanceTaskCursorIfActive(activeTask, false, () => false, persist, jest.fn());
    await flushQueue();
    expect(pendingSaves).toHaveLength(1);
    pendingSaves[0](true);

    await expect(first).resolves.toEqual({...activeTask, indf: 1});
    await flushQueue();
    expect(pendingSaves).toHaveLength(2);
    expect(taskList[0].indf).toBe(1);
    pendingSaves[1](true);
    await expect(second).resolves.toEqual({...activeTask, indf: 0});
    expect(taskList[0].indf).toBe(0);
  });

  test('forward and reverse transitions for different tasks persist complete snapshots in shared FIFO order', async () => {
    const firstTask = taskList[0];
    const secondTask: LearnTask = {...task, name: 'Second task', itemUids: ['a', 'b']};
    taskList = [firstTask, secondTask];
    const deferredWrites: Array<{projection: LearnTask[]; resolve: (outcome: boolean) => void}> = [];
    const persist = (projection: LearnTask[]) => new Promise<boolean>(resolve => {
      deferredWrites.push({projection, resolve});
    });

    const forward = advanceTaskCursorIfActive(firstTask, false, () => false, persist, jest.fn());
    const reverse = advanceTaskCursorIfActive(secondTask, true, () => false, persist, jest.fn());
    await flushQueue();
    expect(deferredWrites).toHaveLength(1);
    expect(deferredWrites[0].projection.map(item => [item.indf, item.indr])).toEqual([[1, 0], [0, 0]]);
    deferredWrites[0].resolve(true);
    await expect(forward).resolves.toEqual({...firstTask, indf: 1});
    await flushQueue();

    expect(deferredWrites).toHaveLength(2);
    expect(deferredWrites[1].projection.map(item => [item.indf, item.indr])).toEqual([[1, 0], [0, 1]]);
    deferredWrites[1].resolve(true);
    await expect(reverse).resolves.toEqual({...secondTask, indr: 1});
    expect(taskList[0].indf).toBe(1);
    expect(taskList[1].indr).toBe(1);
  });

  test('cursor projection is committed only after its queued persistence resolves', async () => {
    const activeTask = taskList[0];
    let resolveFirst!: (persisted: boolean) => void;
    let persistCalls = 0;
    const first = advanceTaskCursorIfActive(
      activeTask,
      false,
      () => false,
      () => {
        persistCalls += 1;
        return new Promise<boolean>(resolve => { resolveFirst = resolve; });
      },
      jest.fn(),
    );
    await flushQueue();
    resolveFirst(true);
    await expect(first).resolves.toMatchObject({indf: 1});

    expect(persistCalls).toBe(1);
    expect(taskList[0].indf).toBe(1);
  });

  test('cancelled reverse transition leaves the forward and reverse cursors untouched', async () => {
    const activeTask = taskList[0];
    activeTask.indr = 1;
    let cancelled = false;
    await advanceTaskCursorIfActive(
      activeTask,
      true,
      () => cancelled,
      async (_projected, isCancelled) => {
        cancelled = true;
        expect(isCancelled()).toBe(true);
        return false;
      },
      jest.fn(),
    );

    expect(taskList[0].indf).toBe(0);
    expect(taskList[0].indr).toBe(1);
    expect(setAppSettingValue).not.toHaveBeenCalled();
  });

  test('successful reverse transition persists and commits only the reverse cursor', async () => {
    const activeTask = taskList[0];
    activeTask.indf = 1;
    activeTask.indr = 0;
    let persistedTask: LearnTask | undefined;

    await expect(advanceTaskCursorIfActive(
      activeTask,
      true,
      () => false,
      async projection => { persistedTask = projection[0]; return true; },
      jest.fn(),
    )).resolves.toMatchObject({indf: 1, indr: 1});

    expect(persistedTask?.indf).toBe(1);
    expect(persistedTask?.indr).toBe(1);
    expect(taskList[0].indf).toBe(1);
    expect(taskList[0].indr).toBe(1);
  });
});
