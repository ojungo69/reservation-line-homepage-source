import { describe, expect, it } from "vitest";
import { FRAME_MS, frameAt, releaseVelocity, type Sample, springFrames, swipeAxis, swipeStep, wheelMotion, type WheelMotion, wheelPx, wheelStep } from "./swipe";

describe("swipeAxis（INT-13-01・02、INT-04-03）", () => {
  it("動いた量が 12px に届くまでは向きを決めない", () => {
    expect(swipeAxis(11, 0)).toBeNull();
    expect(swipeAxis(-8, 8)).toBeNull();
  });

  it("横の動きが縦の 1.5 倍以上なら横にする", () => {
    expect(swipeAxis(-12, 0)).toBe("x");
    expect(swipeAxis(15, -10)).toBe("x");
  });

  it("それ以外は縦にして、ブラウザのスクロールに任せる", () => {
    expect(swipeAxis(14, 10)).toBe("y");
    expect(swipeAxis(0, -12)).toBe("y");
  });
});

describe("swipeStep（INT-13-03、INT-04-01・04）", () => {
  it("操作する幅の 20% を超えて離したら動かし、内容を左へ送ると次、右へ送ると前", () => {
    expect(swipeStep(-75, 375)).toBe(1);
    expect(swipeStep(75, 375)).toBe(-1);
    expect(swipeStep(-74, 375)).toBe(0);
  });

  it("確定の距離は狭い幅でも 64px、広い幅でも 120px にとどめる", () => {
    expect(swipeStep(-63, 200)).toBe(0);
    expect(swipeStep(-64, 200)).toBe(1);
    expect(swipeStep(119, 1024)).toBe(0);
    expect(swipeStep(120, 1024)).toBe(-1);
  });

  it("幅が分からないときは 64px で確定する", () => {
    expect(swipeStep(-64, 0)).toBe(1);
  });

  it("確定の距離に届かなくても、24px 以上を 0.3px/ms 以上の速さで払ったまま離せば動かす", () => {
    expect(swipeStep(-24, 375, -0.3)).toBe(1);
    expect(swipeStep(30, 375, 0.5)).toBe(-1);
    expect(swipeStep(-23, 375, -2)).toBe(0);
    expect(swipeStep(-40, 375, -0.29)).toBe(0);
  });

  it("確定の距離を越えていても、戻す向きに 0.1px/ms 以上で動きながら離せば今の期間のまま", () => {
    expect(swipeStep(-100, 375, 0.1)).toBe(0);
    expect(swipeStep(100, 375, -0.1)).toBe(0);
    expect(swipeStep(-100, 375, 0.09)).toBe(1);
  });

  it("150ms 止まってから 1 回で 15px 戻して離した指（平均 0.1px/ms）は、確定の距離を越えていても今の期間のまま", () => {
    expect(swipeStep(-135, 375, releaseVelocity([{ x: 300, t: 0 }, { x: 150, t: 60 }, { x: 165, t: 210 }], 215))).toBe(0);
  });
});

describe("releaseVelocity（INT-13-03 の速さの求め方）", () => {
  type Row = [name: string, track: Sample[], liftAt: number, speed: number];
  const rows: Row[] = [
    // (1) 終点は最後に横の位置が変わった記録。(2) そこから 40ms より後に離した指は 0。
    ["終点から 40ms ちょうどで離した指は、動いたままの速さ", [{ x: 300, t: 0 }, { x: 255, t: 83 }], 123, -45 / 83],
    ["終点から 40ms より後に離した指は、止めて離したので 0", [{ x: 300, t: 0 }, { x: 255, t: 83 }], 124, 0],
    ["横に止まってから縦にだけ動いた指は、横に止まった時が終点", [{ x: 300, t: 0 }, { x: 230, t: 20 }, { x: 230, t: 71 }], 72, 0],
    ["横に止まって 40ms 以内に離した指は、止まる前の速さ", [{ x: 300, t: 0 }, { x: 230, t: 20 }, { x: 230, t: 50 }], 55, -3.5],
    // (3) 終点とその 1 つ前の記録の区間は、必ず数える。
    ["止まった後の動きが 1 回だけなら、その区間の平均", [{ x: 300, t: 0 }, { x: 200, t: 80 }, { x: 208, t: 130 }], 135, 0.16],
    ["100ms より長い区間でも、最後の区間なら平均", [{ x: 300, t: 0 }, { x: 270, t: 200 }], 205, -0.15],
    // (4) さらに前へさかのぼり、次の 4 つの手前で止める。
    ["終点から 100ms ちょうど前の記録までは数える", [{ x: 10, t: 0 }, { x: 80, t: 50 }, { x: 100, t: 100 }], 100, 0.9],
    ["終点から 100ms より前の記録は数えない", [{ x: 10, t: -1 }, { x: 80, t: 50 }, { x: 100, t: 100 }], 100, 0.4],
    ["同じ横位置の記録（止めていた）の手前で止める", [{ x: 300, t: 0 }, { x: 300, t: 130 }, { x: 270, t: 150 }], 160, -1.5],
    ["40ms より長い間を 0.3px/ms より遅く動いた所（動きの届かない静止）の手前で止める", [{ x: 300, t: 0 }, { x: 286, t: 50 }, { x: 276, t: 60 }], 60, -1],
    ["40ms より長い間でも 0.3px/ms で動いた所は、遅れて届いた動きとして数える", [{ x: 300, t: 0 }, { x: 285, t: 50 }, { x: 275, t: 60 }], 60, -25 / 60],
    ["静止の後に 2 回以上届いた動きは、静止の後だけ", [{ x: 300, t: 0 }, { x: 200, t: 80 }, { x: 202, t: 150 }, { x: 205, t: 160 }], 160, 0.3],
    ["折り返した所の手前で止める", [{ x: 300, t: 0 }, { x: 180, t: 80 }, { x: 190, t: 100 }], 100, 0.5],
    ["折り返した所で止まってから戻した指は、戻し始めから", [{ x: 300, t: 0 }, { x: 220, t: 70 }, { x: 200, t: 80 }, { x: 200, t: 140 }, { x: 205, t: 150 }], 160, 0.5],
    // (5) 起点から終点までの平均。
    ["100ms の動きの平均", [{ x: 300, t: 0 }, { x: 280, t: 50 }, { x: 250, t: 100 }], 110, -0.5],
    ["時刻の進まない記録は 0", [{ x: 0, t: 5 }, { x: 90, t: 5 }], 5, 0],
    ["空の記録は 0", [], 0, 0],
  ];
  it.each(rows)("%s", (_name, track, liftAt, speed) => {
    expect(releaseVelocity(track, liftAt)).toBeCloseTo(speed);
  });
});

describe("springFrames（DESIGN.md §8）", () => {
  it("今の位置から始まり、行き先でぴったり終わる", () => {
    const frames = springFrames(-100, -375, -1.5);
    expect(frames[0]).toBe(-100);
    expect(frames.at(-1)).toBe(-375);
    expect(frames.length).toBeLessThanOrEqual(61);
  });

  it("指の速さのまま動き出し、行き先を越えずに近づく", () => {
    const frames = springFrames(-100, -375, -1.5);
    expect(frames[0] - frames[1]).toBeGreaterThanOrEqual(1.5 * FRAME_MS);
    for (let index = 1; index < frames.length; index++) {
      expect(frames[index]).toBeLessThanOrEqual(frames[index - 1]);
      expect(frames[index]).toBeGreaterThanOrEqual(-375);
    }
  });

  it("行き先のすぐ手前で速く離しても、行き先ちょうどで離しても、その先の期間へはみ出さない", () => {
    expect(Math.min(...springFrames(-370, -375, -4))).toBe(-375);
    expect(springFrames(-375, -375, -1)).toEqual([-375, -375]);
  });

  it("行き先と逆へ動いていた指は、その向きに少し進んでから戻る", () => {
    const frames = springFrames(-60, 0, -0.4);
    expect(frames[1]).toBeLessThan(-60);
    expect(frames.at(-1)).toBe(0);
  });
});

describe("frameAt", () => {
  it("経った時間のコマの間を補い、始まりの前と終わりの後は端にとどめる", () => {
    expect(frameAt([0, 10, 20], 0)).toBe(0);
    expect(frameAt([0, 10, 20], FRAME_MS / 2)).toBe(5);
    expect(frameAt([0, 10, 20], FRAME_MS * 5)).toBe(20);
    expect(frameAt([0, 10, 20], -1)).toBe(0);
  });
});

describe("wheelPx（INT-13-05）", () => {
  it("行や画面の単位の量を px に直す", () => {
    expect(wheelPx(30, 0, 800)).toBe(30);
    expect(wheelPx(3, 1, 800)).toBe(48);
    expect(wheelPx(-1, 2, 800)).toBe(-800);
  });
});

describe("wheelMotion（INT-13-06）", () => {
  // Feeds [ms, px] inputs and returns what wheelMotion gave for each.
  const feed = (inputs: Array<[number, number]>) => {
    let motion: WheelMotion | null = null;
    return inputs.map(([at, px]) => {
      const next = wheelMotion(motion, px, at);
      motion = next.motion;
      return next;
    });
  };
  // Whether each input started a new gesture.
  const pushes = (inputs: Array<[number, number]>) => feed(inputs).map((next) => next.push);
  // `count` timestamps `period` apart, except the gaps given (gap i comes before input i).
  const stamps = (count: number, period: number, gaps: Record<number, number> = {}) => {
    const all = [0];
    for (let i = 1; i < count; i++) all.push(all[i - 1] + (gaps[i] ?? period));
    return all;
  };
  // A lifted finger's momentum: 16ms frames, each keeping 90% of the last.
  const fade = (from: number, at: number, frames: number): Array<[number, number]> =>
    Array.from({ length: frames }, (_, i) => [at + i * 16, from * 0.9 ** i]);

  it("慣性の 4 回続いた減速の後に、いちばん遅いペースの 1.5 倍を超える入力が 2 回続き、2 回目が 0.3px/ms 以上なら新しい操作", () => {
    const momentum = fade(16, 0, 6);
    // The slowest pace is the higher of the last two frames, 10.5px: 16px is 1.52 times it.
    expect(pushes([...momentum, [96, 16], [112, 18]])).toEqual([false, false, false, false, false, false, false, true]);
    // One fast input alone is not a finger: it can be noise in the glide.
    expect(pushes([...momentum, [96, 16], [112, 9]])).not.toContain(true);
    expect(pushes([...momentum, [96, 15], [112, 18]])).not.toContain(true);
  });

  it("減速が 4 回続く前に速くなった入力（まだ加速している指）は、同じ操作", () => {
    expect(pushes([[0, 4], [16, 12], [32, 24], [48, 36], [64, 30], [80, 28], [96, 40], [112, 44]])).not.toContain(true);
  });

  it("慣性の中でも、0.3px/ms に届かない入力は新しい操作にしない", () => {
    // 16ms apart, 4.7px is 0.29px/ms: well above the glide, but not a flick.
    expect(pushes([...fade(2, 0, 6), [96, 4.5], [112, 4.7]])).not.toContain(true);
  });

  it("忙しいページがまとめて遅れて届けた慣性は、コマの数で割るのでペースが変わらず、同じ操作", () => {
    const momentum = fade(16, 0, 10);
    const merged = momentum[6][1] + momentum[7][1] + momentum[8][1];
    expect(pushes([...momentum.slice(0, 6), [momentum[8][0], merged], momentum[9]])).not.toContain(true);
  });

  it("1 コマ分の量で遅れて届いた入力や、指を離すときの長い間は、次の普通の入力を新しい操作にしない", () => {
    const momentum = fade(16, 0, 9);
    // The 7th frame comes 14ms late with one frame's amount; the next frames are on time again.
    const late = momentum.map(([at, px], i): [number, number] => [i >= 6 ? at + 14 : at, px]);
    expect(pushes(late)).not.toContain(true);
  });

  it("新しい操作になった後は、また慣性が 4 回続くまで次の操作を探さない", () => {
    expect(pushes([...fade(16, 0, 6), [96, 30], [112, 60], [128, 90], [144, 120]]).slice(-3)).toEqual([true, false, false]);
  });

  it("入力の間隔は、そのジェスチャーの直近の最短の間に比で最も近い 1 コマ・半コマ・4 分の 1 コマ（60・120・240Hz）で数え、まとめて届いた入力も 1 回分と同じペースにする", () => {
    const at60 = { at: 0, px: 0, speed: 1, fading: 0, slowest: Infinity, rising: 0, gaps: [16.7, 16.7, 16.7] };
    expect(wheelMotion(at60, 6, 16.7).motion.speed).toBeCloseTo(6 / FRAME_MS);
    expect(wheelMotion(at60, 12, 33.4).motion.speed).toBeCloseTo(6 / FRAME_MS);
    const at120 = { ...at60, gaps: [8.3, 8.3, 8.3] };
    expect(wheelMotion(at120, 3, 8.3).motion.speed).toBeCloseTo(3 / (FRAME_MS / 2));
    expect(wheelMotion(at120, 6, 16.6).motion.speed).toBeCloseTo(3 / (FRAME_MS / 2));
    const at240 = { ...at60, gaps: [4.2, 4.2, 4.2] };
    expect(wheelMotion(at240, 2, 8.4).motion.speed).toBeCloseTo(1 / (FRAME_MS / 4));
    // Inputs with no time between them count as a quarter frame apart.
    expect(wheelMotion({ ...at60, gaps: [] }, 3, 0).motion.speed).toBeCloseTo(3 / (FRAME_MS / 4));
    // So does one stamped before the last (a script's event among the browser's): a
    // pace that is not a number would hide every push until the gesture ends.
    expect(wheelMotion({ ...at60, at: 10 }, 3, 5).motion.speed).toBeCloseTo(3 / (FRAME_MS / 4));
  });

  it("120Hz の慣性で、まとめて届いた 2 回分の入力が続いても、新しい操作にしない", () => {
    // 8.3ms inputs keeping 95% each, then a busy page merges pairs of them twice in a row.
    const inputs: Array<[number, number]> = Array.from({ length: 12 }, (_, i) => [i * 8.3, 14 * 0.95 ** i]);
    const next = (i: number) => 14 * 0.95 ** i;
    inputs.push([13 * 8.3, next(12) + next(13)], [15 * 8.3, next(14) + next(15)], [16 * 8.3, next(16)]);
    expect(pushes(inputs)).not.toContain(true);
  });

  it("120Hz の慣性で時刻が揺れても、普通の間の入力を 2 回分と数えず、新しい操作にしない", () => {
    const glide = (times: number[]) => times.map((at, i): [number, number] => [at, 14 * 0.95 ** i]);
    // One gap 2ms short, then two 1.3ms long.
    expect(pushes(glide(stamps(21, 8.3, { 7: 6.3, 8: 9.6, 9: 9.6 })))).not.toContain(true);
    // Inputs 6 to 9 come 1.1ms late, 1.1ms early, on time and 1.1ms late.
    expect(pushes(glide(stamps(21, 8.3, { 6: 9.4, 7: 6.1, 8: 9.4, 9: 9.4, 10: 7.2 })))).not.toContain(true);
  });

  it("60Hz の慣性で、それまでより少し短い間が来ても慣性と分かり、すぐ続けたフリックを新しい操作にする", () => {
    // 3% less each input after the finger, the gaps before inputs 2 and 6 15ms and
    // 14.8ms; the next flick starts 130ms after the first input.
    const amounts = [4, 12, 24, 36, ...[1, 2, 3, 4].map((k) => 36 * 0.97 ** k), 4, 12, 24, 36, 30];
    const result = feed(stamps(13, 16.7, { 2: 15, 6: 14.8 }).map((at, i): [number, number] => [at, amounts[i]]));
    expect(result[7].motion.slowest).not.toBe(Infinity);
    expect(result.map((next) => next.push).indexOf(true)).toBe(11);
  });

  it("120Hz の慣性が 1 コマあたり 3% ずつ減る遅い減速でも、慣性と分かり、すぐ続けたフリックを新しい操作にする", () => {
    // 0.985 an input at 8.3ms is 0.97 a 60Hz frame: a glide, as at 60Hz.
    const glide: Array<[number, number]> = Array.from({ length: 12 }, (_, i) => [i * 8.3, 14 * 0.985 ** i]);
    expect(pushes([...glide, [12 * 8.3, 24], [13 * 8.3, 28]]).slice(-2)).toEqual([false, true]);
  });

  it("目盛りごとに同じ量の横ホイールは、間が空いていくだけでは慣性と数えず、続けて回しても 1 回しか動かさない", () => {
    // 100px a notch, the notches coming further apart and then closer together again.
    const spin: Array<[number, number]> = [0, 33, 83, 150, 233, 333, 383, 433].map((at) => [at, 100]);
    expect(pushes(spin)).not.toContain(true);
  });

  it("時刻の揺れで短い間があっても、0.3px/ms に届かない動きを新しい操作にしない", () => {
    // 60Hz momentum with inputs 7 and 8 1.2ms late and early, then a 4.5px-a-frame drag (0.27px/ms).
    const amounts = [...Array.from({ length: 10 }, (_, i) => 6 * 0.9 ** i), 4.5, 4.5];
    expect(pushes(stamps(12, 16.7, { 7: 17.9, 8: 14.3, 9: 17.9 }).map((at, i): [number, number] => [at, amounts[i]]))).not.toContain(true);
  });
});

describe("wheelStep（INT-13-05、INT-05-05）", () => {
  it("横の量の合計が 80px に届いたら動かし、内容が左へ移る向き（正）は次", () => {
    expect(wheelStep(79)).toBe(0);
    expect(wheelStep(80)).toBe(1);
    expect(wheelStep(-80)).toBe(-1);
  });
});
