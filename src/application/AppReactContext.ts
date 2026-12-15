import {createContext} from 'react';
import type {AppContextStore} from './AppContext';
import type {TaskManager} from './TaskManager';
import type {ApplyTaskUseCase} from './ApplyTaskUseCase';

export type TPages = 'main' | 'score' | 'task' | 'settings';
export type AppContextType = {
  currPage: TPages;
  setCurrPage: (page: TPages) => void | Promise<void>;
  taskState: AppContextStore;
  taskManager: TaskManager;
  applyTask: ApplyTaskUseCase;
};

export const AppContext = createContext<AppContextType | null>(null);
