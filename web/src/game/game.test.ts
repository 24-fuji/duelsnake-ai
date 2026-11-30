// learn/src/env/tests.rs と同じ内容のテスト。両方の実装が同じルールで動くことを確かめる

import { describe, expect, it } from "vitest";
// 盤面の座標などは 16x16 のルールで書いている
import modelFile from "../../../model/recent-model/snake-model-16x16.json";
import { GameEnv, REPETITION_LIMIT, type Action } from "./game";
import { rulesFromConfig, withTimeLimit, type GameRules, type Rules } from "./rules";
import { manhattan, type Direction, type Position } from "./snake";
import {
  encodeObservation,
  fullObservationLengths,
  GRID_CHANNEL_NAMES,
  inputSizes,
  VECTOR_FEATURE_NAMES,
} from "../ai/observation";
import type { ObservationSpec } from "../ai/model";

const baseRules = (): Rules => rulesFromConfig(modelFile.game as GameRules);
const spec = modelFile.observation as ObservationSpec;

/** アイテムの無い盤面で始める */
function emptyEnv(rules: Rules = baseRules()): GameEnv {
  const env = new GameEnv(rules);
  for (const field of env.fields) field.items = [];
  return env;
}

const pos = (x: number, y: number): Position => ({ x, y });
const none: [Action[], Action[]] = [[], []];

/** プレイヤー0が次に移動するティックまで進め、そのティックでは `action` を入力する */
function moveOnce(env: GameEnv, action?: Action): void {
  while (!env.needsDecision(0)) env.step(none);
  env.step([action ? [action] : [], []]);
}

function setBody(env: GameEnv, player: number, body: Position[], dir: Direction): void {
  const snake = env.fields[player].snake;
  snake.body = body.map((p) => ({ ...p }));
  snake.dir = dir;
  snake.lastMovedDir = dir;
}

describe("ルール", () => {
  it("秒数をティック数に四捨五入する", () => {
    const r = baseRules();
    const grid = (modelFile.game as GameRules).grid;
    const timed = rulesFromConfig({ ...(modelFile.game as GameRules), grid: { ...grid, time_limit_seconds: 30 } });
    expect(timed.timeLimitTicks).toBe(300);
    const untimed = rulesFromConfig({ ...(modelFile.game as GameRules), grid: { ...grid, time_limit_seconds: null } });
    expect(untimed.timeLimitTicks).toBeNull();
    expect(r.normalIntervalTicks).toBe(2);
    expect(r.boostIntervalTicks).toBe(1);
    expect(r.boostDurationTicks).toBe(50);
    expect(r.boostCooldownTicks).toBe(75);
    expect(r.appleRespawnTicks).toBe(6);
    expect(r.specialRespawnTicks).toBe(10);
    expect(r.jamDelayTicks).toBe(2);
  });

  it("初期状態", () => {
    const env = new GameEnv(baseRules());
    for (const field of env.fields) {
      expect(field.snake.body).toEqual([pos(8, 8), pos(8, 9), pos(8, 10)]);
      expect(field.snake.dir).toBe("up");
      const count = (kind: string) => field.items.filter((i) => i.kind === kind).length;
      expect([count("normal_apple"), count("poison_apple"), count("gold_apple")]).toEqual([3, 2, 1]);
      expect([count("block_clear"), count("block_jam")]).toEqual([1, 1]);
      for (const item of field.items) {
        expect(field.snake.body).not.toContainEqual(item.pos);
      }
    }
  });

  it("通常は2ティックに1回動き、その直前に行動を決める", () => {
    const env = emptyEnv();
    expect(env.needsDecision(0)).toBe(false);
    env.step(none);
    expect(env.fields[0].snake.head).toEqual(pos(8, 8));
    expect(env.needsDecision(0)).toBe(true);
    env.step(none);
    expect(env.fields[0].snake.head).toEqual(pos(8, 7));
    expect(env.fields[0].snake.length).toBe(3);
  });

  it("直前の移動と逆向きの入力は無視する", () => {
    const env = emptyEnv();
    env.step([["left"], []]);
    env.step([["down"], []]);
    expect(env.fields[0].snake.alive).toBe(true);
    expect(env.fields[0].snake.head).toEqual(pos(7, 8));
  });

  it("同じティックの複数入力は順に反映する", () => {
    const env = emptyEnv();
    env.step(none);
    env.step([["left", "down", "boost"], []]);
    expect(env.fields[0].snake.head).toEqual(pos(7, 8));
    expect(env.fields[0].snake.boostRemaining).toBeGreaterThan(0);
  });

  it("普通のリンゴでスコアが増え、次の移動から伸びる", () => {
    const env = emptyEnv();
    env.fields[0].items.push({ pos: pos(8, 7), kind: "normal_apple" });
    moveOnce(env);
    const snake = env.fields[0].snake;
    expect([snake.score, snake.length, snake.pendingGrowth]).toEqual([1, 3, 1]);
    expect(env.fields[0].items).toEqual([]);
    expect(env.fields[0].eaten).toBe("normal_apple");

    // 取ったことが残るのは、取ったティックだけ
    env.step(none);
    expect(env.fields[0].eaten).toBeNull();

    moveOnce(env);
    expect(env.fields[0].snake.length).toBe(4);
    for (let i = 0; i < 3; i++) env.step(none);
    expect(env.fields[0].items).toEqual([]);
    env.step(none);
    expect(env.fields[0].items.length).toBe(1);
  });

  it("金のリンゴで3マス伸びる", () => {
    const env = emptyEnv();
    env.fields[0].items.push({ pos: pos(8, 7), kind: "gold_apple" });
    for (let i = 0; i < 4; i++) moveOnce(env);
    const snake = env.fields[0].snake;
    expect([snake.score, snake.length]).toEqual([3, 6]);
  });

  it("毒リンゴで即座に縮み、スコアは負にならない", () => {
    const env = emptyEnv();
    env.fields[0].items.push({ pos: pos(8, 7), kind: "poison_apple" });
    moveOnce(env);
    const snake = env.fields[0].snake;
    expect([snake.score, snake.length, snake.alive]).toEqual([0, 1, true]);
  });

  it("毒リンゴは先に伸びる予定を打ち消す", () => {
    const env = emptyEnv();
    env.fields[0].snake.pendingGrowth = 3;
    env.fields[0].items.push({ pos: pos(8, 7), kind: "poison_apple" });
    moveOnce(env);
    const snake = env.fields[0].snake;
    expect([snake.length, snake.pendingGrowth]).toEqual([4, 0]);
  });

  it("伸びている途中でなければ尻尾のマスに進める", () => {
    const body = [pos(8, 8), pos(9, 8), pos(9, 9), pos(8, 9)];
    for (const [growth, alive] of [
      [0, true],
      [1, false],
    ] as const) {
      const env = emptyEnv();
      setBody(env, 0, body, "left");
      env.fields[0].snake.dir = "down";
      env.fields[0].snake.pendingGrowth = growth;
      moveOnce(env);
      expect(env.fields[0].snake.alive).toBe(alive);
    }
  });

  it("壁にぶつかると即敗北", () => {
    const env = emptyEnv();
    setBody(env, 0, [pos(8, 0), pos(8, 1), pos(8, 2)], "up");
    env.fields[0].snake.score = 10;
    moveOnce(env);
    expect(env.result).toEqual({ winner: 1, reason: "death" });
  });

  it("お邪魔ブロックにぶつかると即敗北", () => {
    const env = emptyEnv();
    env.fields[1].obstacles.push(pos(8, 7));
    moveOnce(env);
    expect(env.result?.winner).toBe(0);
  });

  it("同時に死んだらスコアで決める", () => {
    for (const [scores, winner] of [
      [[2, 5], 1],
      [[4, 4], null],
    ] as const) {
      const env = emptyEnv();
      for (const p of [0, 1]) {
        setBody(env, p, [pos(3, 0), pos(3, 1)], "up");
        env.fields[p].snake.score = scores[p];
      }
      moveOnce(env);
      expect(env.result).toEqual({ winner, reason: "death" });
    }
  });

  /** 盤面のすべてのマスを、左上から 1 行ごとに折り返してたどる順に並べる */
  function serpentine(width: number, height: number): Position[] {
    return Array.from({ length: width * height }, (_, i) => {
      const [y, k] = [Math.floor(i / width), i % width];
      return pos(y % 2 === 0 ? k : width - 1 - k, y);
    });
  }

  /**
   * 5 × 5 の盤面で、`players` のヘビがあと 1 マスで盤面を埋める状態にする。
   * 最初のマスにはお邪魔ブロックを置き、最後のマスだけを空け、頭はその手前で右を向く
   */
  function envOneCellBeforeFilled(players: number[], growth: number): GameEnv {
    const env = emptyEnv({ ...baseRules(), width: 5, height: 5 });
    const path = serpentine(5, 5);
    for (const p of players) {
      env.fields[p].obstacles.push(path[0]);
      setBody(env, p, path.slice(1, 24).reverse(), "right");
      env.fields[p].snake.pendingGrowth = growth;
    }
    return env;
  }

  it("お邪魔ブロック以外のすべてのマスを埋めたら勝ち", () => {
    const env = envOneCellBeforeFilled([0], 1);
    env.fields[1].snake.score = 10;
    moveOnce(env);
    expect(env.result).toEqual({ winner: 0, reason: "filled" });

    // 伸びる予定が無ければ尻尾が退くので、埋まらずに続く
    const noGrowth = envOneCellBeforeFilled([0], 0);
    moveOnce(noGrowth);
    expect(noGrowth.isOver).toBe(false);
  });

  it("同時に埋めたらスコアで決める", () => {
    for (const [scores, winner] of [
      [[2, 5], 1],
      [[4, 4], null],
    ] as const) {
      const env = envOneCellBeforeFilled([0, 1], 1);
      for (const p of [0, 1]) env.fields[p].snake.score = scores[p];
      moveOnce(env);
      expect(env.result).toEqual({ winner, reason: "filled" });
    }
  });

  it("時間切れはスコアで決める", () => {
    const env = emptyEnv({ ...withTimeLimit(baseRules(), 30), normalIntervalTicks: 10_000 });
    env.fields[0].snake.score = 3;
    for (let i = 0; i < 299; i++) env.step(none);
    expect(env.isOver).toBe(false);
    expect(env.remainingTicks).toBe(1);
    env.step(none);
    expect(env.result).toEqual({ winner: 0, reason: "time_up" });
  });

  it("制限時間なしなら、ぶつかるか盤面を埋めるまで続く", () => {
    const env = emptyEnv({ ...withTimeLimit(baseRules(), 0), normalIntervalTicks: 10_000 });
    env.fields[0].snake.score = 3;
    for (let i = 0; i < 5000; i++) env.step(none);
    expect(env.isOver).toBe(false);
    expect(env.remainingTicks).toBeNull();
  });

  /** 2 匹とも 2x2 の四角を回り続ける (1 周 4 手 = 8 ティック)。四角の角ごとに次の向きを入力する */
  const circleAction = (env: GameEnv, player: number): Action[] => {
    const { x, y } = env.fields[player].snake.head;
    if (x === 1 && y === 1) return ["right"];
    if (x === 2 && y === 1) return ["down"];
    if (x === 2 && y === 2) return ["left"];
    return ["up"];
  };

  const circlingEnv = (): GameEnv => {
    const env = emptyEnv(withTimeLimit(baseRules(), 0));
    for (const p of [0, 1]) setBody(env, p, [pos(1, 1), pos(1, 2), pos(2, 2)], "up");
    return env;
  };

  it("同じ局面が 3 回目に現れたら (ループの 3 周目に入ったら) 千日手としてスコアで決める", () => {
    const env = circlingEnv();
    env.fields[1].snake.score = 2;
    while (!env.isOver && env.tick < 1000) env.step([circleAction(env, 0), circleAction(env, 1)]);
    expect(env.result).toEqual({ winner: 1, reason: "repetition" });
    // 最初の 1 ティック目の局面が 8 ティックごとに戻り、3 回目 (2 周したあと) で決着する
    expect(env.tick).toBe(1 + 8 * (REPETITION_LIMIT - 1));
    expect(env.fields.every((f) => f.snake.alive)).toBe(true);
  });

  /** 3x2 の長方形 (x 5〜7, y 1〜2) を回り続ける (1 周 6 手 = 12 ティック) */
  const rectangleAction = (env: GameEnv, player: number): Action[] => {
    const { x, y } = env.fields[player].snake.head;
    if (y === 1 && (x === 5 || x === 6)) return ["right"];
    if (x === 7 && y === 1) return ["down"];
    if (y === 2 && (x === 7 || x === 6)) return ["left"];
    return ["up"];
  };

  it("長さの違うループもフィールドごとに数えて千日手にする", () => {
    const env = emptyEnv(withTimeLimit(baseRules(), 0));
    setBody(env, 0, [pos(1, 1), pos(1, 2), pos(2, 2)], "up");
    setBody(env, 1, [pos(5, 1), pos(5, 2), pos(6, 2)], "up");
    while (!env.isOver && env.tick < 1000) env.step([circleAction(env, 0), rectangleAction(env, 1)]);
    expect(env.result?.reason).toBe("repetition");
    // 長いほうのループ (12 ティック) が 2 周して 3 周目に入ったところで決着する
    expect(env.tick).toBe(1 + 12 * (REPETITION_LIMIT - 1));
  });

  it("千日手で同点なら引き分け", () => {
    const env = circlingEnv();
    while (!env.isOver && env.tick < 1000) env.step([circleAction(env, 0), circleAction(env, 1)]);
    expect(env.result).toEqual({ winner: null, reason: "repetition" });
  });

  it("制限時間は秒数で変えられる", () => {
    expect(withTimeLimit(baseRules(), 90).timeLimitTicks).toBe(900);
    expect(withTimeLimit(baseRules(), 0).timeLimitTicks).toBeNull();
  });

  it("お邪魔ブロックは遅れて相手の頭から離れた位置に出る", () => {
    for (let n = 0; n < 20; n++) {
      const env = new GameEnv(baseRules());
      env.fields[0].snake.heldItem = "block_jam";
      env.step([["use_item"], []]);
      expect(env.fields[0].snake.heldItem).toBeNull();
      env.step(none);
      expect(env.fields[1].obstacles).toEqual([]);
      env.step(none);
      expect(env.fields[1].obstacles.length).toBe(1);
      const block = env.fields[1].obstacles[0];
      expect(manhattan(block, env.fields[1].snake.head)).toBeGreaterThan(2);
      expect(env.fields[1].items.map((i) => i.pos)).not.toContainEqual(block);
    }
  });

  it("ブロック消去は自分のブロックだけ消す", () => {
    const env = emptyEnv();
    env.fields[0].obstacles = [pos(0, 0), pos(1, 1)];
    env.fields[1].obstacles = [pos(0, 0)];
    env.fields[0].snake.heldItem = "block_clear";
    env.step([["use_item"], []]);
    expect(env.fields[0].obstacles).toEqual([]);
    expect(env.fields[1].obstacles.length).toBe(1);
  });

  it("ブースト中は毎ティック動き、終了後はクールダウンに入る", () => {
    const env = emptyEnv({ ...baseRules(), boostDurationTicks: 6, boostCooldownTicks: 4 });
    setBody(env, 0, [pos(0, 15)], "right");
    moveOnce(env, "boost");
    expect(env.fields[0].snake.head).toEqual(pos(1, 15));
    const xs: number[] = [];
    for (let i = 0; i < 8; i++) {
      env.step(none);
      xs.push(env.fields[0].snake.head.x);
    }
    expect(xs).toEqual([2, 3, 4, 5, 6, 6, 7, 7]);
    expect(env.fields[0].snake.boostReady).toBe(false);
    env.step(none);
    expect(env.fields[0].snake.boostReady).toBe(true);
  });
});

describe("観測", () => {
  it("残り時間は制限時間に対する割合で、制限時間なしならいつも 1", () => {
    const vector = new Float32Array(22);
    const grid = new Float32Array(17 * 16 * 16);
    const timed = emptyEnv({ ...withTimeLimit(baseRules(), 30), normalIntervalTicks: 10_000 });
    for (let i = 0; i < 75; i++) timed.step(none);
    encodeObservation(timed, 0, spec, grid, vector);
    expect(vector[9]).toBe(0.75);

    const untimed = emptyEnv({ ...withTimeLimit(baseRules(), 0), normalIntervalTicks: 10_000 });
    for (let i = 0; i < 5000; i++) untimed.step(none);
    encodeObservation(untimed, 0, spec, grid, vector);
    expect(vector[9]).toBe(1);
  });

  it("自分のフィールドから見た観測を作る", () => {
    const env = emptyEnv();
    env.fields[0].items.push({ pos: pos(2, 3), kind: "gold_apple" });
    env.fields[0].snake.score = 5;
    env.fields[1].snake.heldItem = "block_jam";

    const plane = 16 * 16;
    const grid = new Float32Array(17 * plane);
    const vector = new Float32Array(22);
    encodeObservation(env, 0, spec, grid, vector);
    const at = (c: number, x: number, y: number) => grid[c * plane + y * 16 + x];

    expect(at(0, 8, 8)).toBe(1);
    expect(at(1, 8, 9)).toBe(1);
    expect(at(1, 8, 10)).toBe(0.5);
    expect(at(3, 2, 3)).toBe(1);
    expect(grid.subarray(8 * plane, 9 * plane).every((v) => v === 1)).toBe(true);
    expect(Array.from(vector.subarray(0, 4))).toEqual([1, 0, 0, 0]);
    expect([vector[8], vector[9], vector[10], vector[11]]).toEqual([1, 1, 0.5, 1]);

    encodeObservation(env, 1, spec, grid, vector);
    expect([vector[10], vector[11]]).toEqual([-0.5, 0]);
  });

  it("相手のフィールドと状態も観測に入れる", () => {
    const env = emptyEnv();
    env.fields[1].items.push({ pos: pos(4, 5), kind: "poison_apple" });
    env.fields[1].obstacles.push(pos(1, 1));
    env.fields[1].snake.heldItem = "block_clear";
    env.fields[1].snake.pendingGrowth = 2;
    env.fields[1].snake.boostRemaining = 25;
    env.fields[1].incomingJams.push(3);

    const plane = 16 * 16;
    const { grid: g, vector: v } = fullObservationLengths(env.rules);
    const [grid0, grid1] = [new Float32Array(g), new Float32Array(g)];
    const [vector0, vector1] = [new Float32Array(v), new Float32Array(v)];
    encodeObservation(env, 0, spec, grid0, vector0);
    encodeObservation(env, 1, spec, grid1, vector1);

    // プレイヤー 0 から見た相手の 8 チャネル (9〜16) は、プレイヤー 1 から見た自分の 8 チャネル (0〜7) と同じ
    expect(Array.from(grid0.subarray(9 * plane, 17 * plane))).toEqual(Array.from(grid1.subarray(0, 8 * plane)));
    expect(grid0[(9 + 4) * plane + 5 * 16 + 4]).toBe(1);
    expect(grid0[16 * plane + 16 + 1]).toBe(1);
    expect(grid0.subarray(4 * plane, 5 * plane).every((x) => x === 0)).toBe(true);
    expect(grid0.subarray(7 * plane, 8 * plane).every((x) => x === 0)).toBe(true);

    // 相手の状態 (13〜21) は、相手から見た自分の状態と同じ値
    expect(Array.from(vector0.subarray(13, 17))).toEqual(Array.from(vector1.subarray(0, 4)));
    expect([vector0[17], vector0[18], vector0[19], vector0[20], vector0[21]]).toEqual([
      vector1[4],
      1,
      vector1[7],
      vector1[8],
      vector1[12],
    ]);
    expect(vector0[19]).toBe(0.5);
    expect(vector0[21]).toBeGreaterThan(0);
  });

  it("古いモデルの観測は今の観測の先頭部分として扱う", () => {
    const withNames = (grid: readonly string[], vector: readonly string[]): ObservationSpec => ({
      ...spec,
      grid_channels: [...grid],
      vector_features: [...vector],
    });
    // 相手の盤面を足す前の観測 (盤面 9 チャネル / 状態 13 個)
    expect(inputSizes(withNames(GRID_CHANNEL_NAMES.slice(0, 9), VECTOR_FEATURE_NAMES.slice(0, 13)))).toEqual({
      gridChannels: 9,
      vectorFeatures: 13,
    });
    expect(inputSizes(withNames(GRID_CHANNEL_NAMES, VECTOR_FEATURE_NAMES))).toEqual({
      gridChannels: 17,
      vectorFeatures: 22,
    });
    const swapped = [...GRID_CHANNEL_NAMES.slice(0, 9)];
    [swapped[0], swapped[1]] = [swapped[1], swapped[0]];
    expect(inputSizes(withNames(swapped, VECTOR_FEATURE_NAMES.slice(0, 13)))).toBeNull();
    expect(inputSizes(withNames(GRID_CHANNEL_NAMES, [...VECTOR_FEATURE_NAMES, "unknown"]))).toBeNull();
  });
});
