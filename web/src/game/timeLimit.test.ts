import { describe, expect, it } from "vitest";
import { formatTimeLimit, MAX_TIME_LIMIT, nearestStep, parseTimeLimit, TIME_LIMIT_STEPS } from "./timeLimit";

describe("制限時間の選び方", () => {
  it("スライダーは左端が制限なしで、その次から 30〜120 秒を 10 秒刻み", () => {
    expect(TIME_LIMIT_STEPS).toEqual([0, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]);
  });

  it("目盛りに無い秒数は近い目盛りに置く", () => {
    expect(nearestStep(0)).toBe(0);
    expect(nearestStep(30)).toBe(1);
    expect(nearestStep(120)).toBe(10);
    expect(nearestStep(44)).toBe(2);
    expect(nearestStep(10)).toBe(0);
    expect(nearestStep(20)).toBe(1);
    expect(nearestStep(600)).toBe(10);
  });

  it("入力欄の文字を秒数にする。空欄と 0 は制限なし", () => {
    expect(parseTimeLimit("45")).toBe(45);
    expect(parseTimeLimit(" 90 ")).toBe(90);
    expect(parseTimeLimit("12.6")).toBe(13);
    expect(parseTimeLimit("")).toBe(0);
    expect(parseTimeLimit("0")).toBe(0);
    expect(parseTimeLimit("99999")).toBe(MAX_TIME_LIMIT);
    expect(parseTimeLimit("abc")).toBeNull();
    expect(parseTimeLimit("-5")).toBeNull();
  });

  it("制限時間を分と秒で表す", () => {
    expect(formatTimeLimit(0)).toBe("なし");
    expect(formatTimeLimit(45)).toBe("45 秒");
    expect(formatTimeLimit(90)).toBe("1 分 30 秒");
    expect(formatTimeLimit(3600)).toBe("60 分");
  });
});
