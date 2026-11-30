/** 制限時間の選び方。対戦と一人モードで共通 (秒で扱い、0 は制限なし) */

/** スライダーの目盛り (秒)。左端の 0 が制限なしで、その次から 30 秒から 120 秒まで 10 秒刻み */
export const TIME_LIMIT_STEPS: readonly number[] = [0, ...Array.from({ length: 10 }, (_, i) => 30 + i * 10)];
/** 制限時間の既定値 (秒) */
export const DEFAULT_TIME_LIMIT = 30;
/** 数字で直接指定できる制限時間の上限 (秒) */
export const MAX_TIME_LIMIT = 3600;

/** 秒数にいちばん近いスライダーの目盛りの位置。目盛りに無い秒数 (数字で直接指定したもの) は近い目盛りに置く */
export function nearestStep(seconds: number): number {
  let best = 0;
  TIME_LIMIT_STEPS.forEach((step, i) => {
    if (Math.abs(step - seconds) < Math.abs(TIME_LIMIT_STEPS[best] - seconds)) best = i;
  });
  return best;
}

/**
 * 入力欄に打った文字を制限時間 (秒) にする。空欄と 0 は制限なし (0)。
 * 小数は四捨五入し、上限を超えたら上限にする。数字でなければ null
 */
export function parseTimeLimit(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed === "") return 0;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.min(Math.round(value), MAX_TIME_LIMIT);
}

/** 制限時間の表示。0 は「なし」、それ以外は「1 分 30 秒」のように表す */
export function formatTimeLimit(seconds: number): string {
  if (seconds === 0) return "なし";
  const [minutes, rest] = [Math.floor(seconds / 60), seconds % 60];
  return [minutes > 0 ? `${minutes} 分` : "", rest > 0 ? `${rest} 秒` : ""].filter(Boolean).join(" ");
}
