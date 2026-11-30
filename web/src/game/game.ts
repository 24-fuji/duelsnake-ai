import { Field, randomPicker, type Picker } from "./field";
import type { Rules } from "./rules";

export const NUM_PLAYERS = 2;

/**
 * 両方のフィールドがそれぞれ同じ局面にこの回数だけ戻ったら (どちらもループが 2 周して 3 周目に入ったら)、
 * 千日手としてスコアで勝敗を決める。2 つのフィールドは別々に動くので、ループの長さが違っても見つけられるよう、フィールドごとに数える
 */
export const REPETITION_LIMIT = 3;

/** プレイヤーの行動。並び順がモデル出力 (Q 値) の並びになる */
export type Action = "up" | "down" | "left" | "right" | "boost" | "use_item";

export const ACTIONS: readonly Action[] = ["up", "down", "left", "right", "boost", "use_item"];

/** filled はお邪魔ブロック以外のすべてのマスをヘビで埋めたこと。repetition は同じ局面の繰り返し (千日手) */
export type EndReason = "filled" | "death" | "time_up" | "repetition";

export interface GameResult {
  /** null は引き分け */
  winner: number | null;
  reason: EndReason;
}

export type PlayerInputs = readonly [readonly Action[], readonly Action[]];

/** 2人対戦1試合分の環境 (learn/src/env/game.rs と同じルール) */
export class GameEnv {
  readonly rules: Rules;
  fields: [Field, Field];
  tick = 0;
  result: GameResult | null = null;
  /** アイテムとお邪魔ブロックの出現位置の選び方 */
  pick: Picker;
  /** フィールドごとの、これまでに現れた局面ごとの回数。千日手の判定に使う */
  private readonly seen = [new Map<string, number>(), new Map<string, number>()];

  constructor(rules: Rules, pick: Picker = randomPicker) {
    this.rules = rules;
    this.pick = pick;
    this.fields = [new Field(rules, pick), new Field(rules, pick)];
    this.recordPosition();
  }

  /**
   * フィールドごとに今の局面を数え、両方とも REPETITION_LIMIT 回目以上か (千日手か) を返す。
   * 局面にティック数は入れない (同じ局面なら、そこからの進み方は同じになるため)
   */
  private recordPosition(): boolean {
    let repeated = true;
    this.fields.forEach((field, p) => {
      const key = field.stateKey();
      const count = (this.seen[p].get(key) ?? 0) + 1;
      this.seen[p].set(key, count);
      if (count < REPETITION_LIMIT) repeated = false;
    });
    return repeated;
  }

  get isOver(): boolean {
    return this.result !== null;
  }

  /** 残りのティック数。制限時間なしなら null */
  get remainingTicks(): number | null {
    const limit = this.rules.timeLimitTicks;
    return limit === null ? null : Math.max(0, limit - this.tick);
  }

  /** このプレイヤーが次のティックの前に行動を決める必要があるか */
  needsDecision(player: number): boolean {
    return !this.isOver && this.fields[player].snake.movesNextTick;
  }

  /**
   * 1ティック進める。`inputs[p]` はこのティックに反映するプレイヤー p の入力で、押した順に並べる。
   * AI は行動を決めるティックに1つだけ、人間は前のティック以降に押したものをすべて渡す
   */
  step(inputs: PlayerInputs): void {
    if (this.isOver) return;
    this.tick += 1;

    for (const field of this.fields) {
      field.processPending(this.rules, this.pick);
    }
    inputs.forEach((actions, player) => {
      for (const action of actions) this.applyAction(player, action);
    });
    for (const field of this.fields) {
      field.updateSnake(this.rules);
    }

    this.result = this.judge();
    if (this.result === null && this.recordPosition()) {
      this.result = { winner: this.leaderByScore(), reason: "repetition" };
    }
  }

  private applyAction(player: number, action: Action): void {
    const field = this.fields[player];
    const snake = field.snake;
    switch (action) {
      case "up":
      case "down":
      case "left":
      case "right":
        snake.turn(action);
        break;
      case "boost":
        snake.tryBoost(this.rules);
        break;
      case "use_item": {
        const held = snake.heldItem;
        snake.heldItem = null;
        if (held === "block_clear") {
          field.obstacles = [];
        } else if (held === "block_jam") {
          this.fields[1 - player].incomingJams.push(this.rules.jamDelayTicks);
        }
        break;
      }
    }
  }

  private judge(): GameResult | null {
    // 盤面を埋めたら、相手の生死やスコアに関わらず勝ち
    const [fa, fb] = this.fields.map((f) => f.isFilled(this.rules));
    if (fa && !fb) return { winner: 0, reason: "filled" };
    if (!fa && fb) return { winner: 1, reason: "filled" };
    if (fa && fb) return { winner: this.leaderByScore(), reason: "filled" };
    const [a, b] = this.fields.map((f) => f.snake.alive);
    if (a && !b) return { winner: 0, reason: "death" };
    if (!a && b) return { winner: 1, reason: "death" };
    if (!a && !b) return { winner: this.leaderByScore(), reason: "death" };
    const limit = this.rules.timeLimitTicks;
    if (limit !== null && this.tick >= limit) return { winner: this.leaderByScore(), reason: "time_up" };
    return null;
  }

  private leaderByScore(): number | null {
    const [a, b] = this.fields.map((f) => f.snake.score);
    if (a > b) return 0;
    if (a < b) return 1;
    return null;
  }
}
