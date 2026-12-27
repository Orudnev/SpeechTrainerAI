import type {MssHintSnapshot} from './mssAlgorithm';

/**
 * Tracks distinct word hints for one in-progress answer.
 * Callers pass already-normalized phrase words; repeated requests for the same
 * normalized word do not increase hintedWordCount.
 */
export class MssHintTracker {
  private readonly hintedWords = new Set<string>();
  private fullPhraseHint = false;

  recordWordHint(normalizedWord: string): void {
    const word = normalizedWord.trim();
    if (word) this.hintedWords.add(word);
  }

  recordFullPhraseHint(): void {
    this.fullPhraseHint = true;
  }

  snapshot(totalWordCount: number): MssHintSnapshot {
    if (!Number.isSafeInteger(totalWordCount) || totalWordCount <= 0) {
      throw new RangeError('totalWordCount must be a positive safe integer');
    }
    if (this.hintedWords.size > totalWordCount) {
      throw new RangeError('hintedWordCount cannot exceed totalWordCount');
    }
    return Object.freeze({
      hintedWordCount: this.hintedWords.size,
      totalWordCount,
      fullPhraseHint: this.fullPhraseHint,
    });
  }

  reset(): void {
    this.hintedWords.clear();
    this.fullPhraseHint = false;
  }
}
