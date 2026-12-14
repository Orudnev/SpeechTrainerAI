jest.mock('../src/db/settings', () => ({
  getAppSettingValue: jest.fn(),
  setAppSettingValue: jest.fn(),
}));
jest.mock('../src/db/speechDb', () => ({MSS: jest.fn()}));
jest.mock('../src/helpers/buildResultUpdate', () => ({minItemInterval: 0}));

import {getAppSettingValue, setAppSettingValue} from '../src/db/settings';
import {
  advanceTaskCursorIfActive,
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
    jest.clearAllMocks();
  });

  test('cancellation before transition has no cursor or persistence side effect', async () => {
    let persistCalls = 0;
    const activeTask = taskList[0];

    const result = await advanceTaskCursorIfActive(
      activeTask, false, () => true,
      async () => { persistCalls += 1; return true; },
      jest.fn(),
    );

    expect(result).toBeNull();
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

  test('cancellation after persistence leaves durable projection ahead of the live cursor', async () => {
    let cancelled = false;
    let persistedCursor: number | null = null;
    const activeTask = taskList[0];

    const result = await advanceTaskCursorIfActive(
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

    expect(result).toBeNull();
    expect(persistedCursor).toBe(1);
    expect(activeTask.indf).toBe(0);
    expect(setAppSettingValue).not.toHaveBeenCalled();
  });

  test('legacy matched cursor helper mutates the live cursor before its caller persists settings', () => {
    (getAppSettingValue as jest.Mock).mockImplementation((key: string) => {
      if (key === 'taskList') return taskList;
      if (key === 'reverseMode') return false;
      if (key === 'selectedTaskName') return 'Task';
      throw new Error(`Unexpected setting: ${key}`);
    });
    const activeTask = taskList[0];

    const nextTask = getItemUid('next');

    expect(nextTask).toBe(activeTask);
    expect(activeTask.indf).toBe(1);
    expect(setAppSettingValue).toHaveBeenCalledWith('taskList', taskList);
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

    expect(result).toBe(activeTask);
    expect(activeTask.indf).toBe(1);
    expect(persistedCursor).toBe(1);
    expect(setAppSettingValue).toHaveBeenCalledTimes(1);
  });

  test('legacy behavior: persistence failure still advances for Skip Phrase', async () => {
    const activeTask = taskList[0];
    const saveError = new Error('settings database unavailable');
    const reportError = jest.fn();
    const result = await advanceTaskCursorIfActive(
      activeTask,
      false,
      () => false,
      async () => { throw saveError; },
      reportError,
    );

    expect(result).toBe(activeTask);
    expect(activeTask.indf).toBe(1);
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

    expect(activeTask.indf).toBe(0);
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

    expect(activeTask.indf).toBe(1);
    expect(getTaskItemIndex([], activeTask, false)).toBe(-1);
  });

  test('duplicate concurrent calls from the same cursor do not advance twice', async () => {
    const activeTask = taskList[0];
    const pendingSaves: Array<(saved: boolean) => void> = [];
    const persist = (projected: LearnTask[]) => new Promise<boolean>(resolve => {
      expect(projected[0].indf).toBe(1);
      pendingSaves.push(resolve);
    });
    const first = advanceTaskCursorIfActive(activeTask, false, () => false, persist, jest.fn());
    const second = advanceTaskCursorIfActive(activeTask, false, () => false, persist, jest.fn());
    await Promise.resolve();
    pendingSaves[0](true);
    pendingSaves[1](true);

    await Promise.all([first, second]);
    expect(activeTask.indf).toBe(1);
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

    expect(activeTask.indf).toBe(0);
    expect(activeTask.indr).toBe(1);
    expect(setAppSettingValue).not.toHaveBeenCalled();
  });
});
