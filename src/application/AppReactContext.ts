import {createContext} from 'react';
import type {AppContextStore} from './AppContext';
import type {TaskManager} from './TaskManager';
import type {ApplyTaskUseCase} from './ApplyTaskUseCase';
import type {TrainingController} from './TrainingController';
import type {MatchedOperationUseCase} from './MatchedOperationUseCase';
import type {SetTrainingDirectionUseCase} from './SetTrainingDirectionUseCase';
import type {SetPhraseDifficultyUseCase} from './SetPhraseDifficultyUseCase';

export type TPages = 'main' | 'score' | 'task' | 'settings';
export type AppContextType = {
  currPage: TPages;
  setCurrPage: (page: TPages) => void | Promise<void>;
  taskState: AppContextStore;
  taskManager: TaskManager;
  applyTask: ApplyTaskUseCase;
  trainingController: TrainingController;
  matchedOperation: MatchedOperationUseCase;
  setTrainingDirection: SetTrainingDirectionUseCase;
  setPhraseDifficulty: SetPhraseDifficultyUseCase;
  startupStatus: import('./useStartup').StartupState['status'];
  isStartupReady: () => boolean;
};

export const AppContext = createContext<AppContextType | null>(null);
