import {useEffect, useState} from 'react';
import {TtsService} from '../speech/tts/TtsService';

export function useTrainerTtsReady(reportStartupFailure?: (reason: unknown) => void): boolean {
  const [ttsInitialized, setTtsInitialized] = useState(false);

  useEffect(() => {
    let active = true;
    void TtsService.waitReady().then(
      () => { if (active) setTtsInitialized(true); },
      error => { if (active) reportStartupFailure?.(error); },
    );
    return () => { active = false; };
  }, [reportStartupFailure]);

  return ttsInitialized;
}
