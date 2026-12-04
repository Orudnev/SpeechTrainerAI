import { getRecencyFactor, pickNextPhraseIndex } from "../src/components/phraseSelection";
import { MSS, SpItem } from "../src/db/speechDb";


const testItems: Partial<SpItem>[] = [
  { cntf: 0, tsf: 0, correctf: 10, dwf: 0, streakf: 0 },
];

function wt(
  allItems: SpItem[],
  currentUid: string,
  reverseMode: boolean,
  recentHistory: string[]
){
  const weighted = allItems.map((item, index) => {
    const weakness = MSS(item, reverseMode);
    const recencyFactor = getRecencyFactor(item.uid, recentHistory);
    const sameAsCurrentFactor = item.uid === currentUid ? 0.01 : 1;

    return {
      index,
      weight: weakness * recencyFactor * sameAsCurrentFactor,
    };
  });
}

function item(uid: string, partial: Partial<SpItem> = {}): SpItem {
  return {
    uid,
    topic: "t",
    q: "q",
    a: "a",
    ...partial,
  };
}

describe("phrase selection", () => {
  
  // it("treats unseen items as weak even with zero duration", () => {
  //   const unseen = item("u", { cntf: 0, dwf: 0 });
  //   const seenFast = item("s", { cntf: 5, dwf: 500 });

  //   expect(getWeaknessScore(unseen, false)).toBeGreaterThan(
  //     getWeaknessScore(seenFast, false)
  //   );
  // });

  it("does not always pick the first element", () => {
    const items = [
      item("a", { cntf: 1, dwf: 1000 }),
      item("b", { cntf: 1, dwf: 1000 }),
      item("c", { cntf: 1, dwf: 1000 }),
    ];
    const randomValues = [0.05, 0.45, 0.85];
    const picks = randomValues.map((v) => {
      const spy = jest.spyOn(Math, "random").mockReturnValue(v);
      const picked = pickNextPhraseIndex(items, "z", false, []);
      spy.mockRestore();
      return picked;
    });
    console.log(`picks:${picks}`);
    expect(new Set(picks).size).toBeGreaterThan(1);
    expect(picks).toEqual([0, 1, 2]);
  });
});
