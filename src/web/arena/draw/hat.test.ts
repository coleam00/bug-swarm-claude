// The bug coin hat's look: on top of the robot, centred, clear of the name tag.
import { expect, test } from "bun:test";
import { PLAYER_RADIUS } from "../../../shared/arena/constants";
import { NAME_ABOVE, NAME_ASCENT } from "../tag";
import { drawHat, hatShape } from "./hat";

test("the hat sits on the robot's top, centred, its brim wider than its crown", () => {
  const { brim, crown, band } = hatShape(500, 300);
  for (const r of [brim, crown, band]) expect(r.x + r.w / 2).toBeCloseTo(500, 9);
  expect(brim.w).toBeGreaterThan(crown.w);
  // The brim rests just into the body (its bottom between the centre and the body's top edge).
  expect(brim.y + brim.h).toBeGreaterThan(300 - PLAYER_RADIUS);
  expect(brim.y + brim.h).toBeLessThan(300);
  // The crown stands on the brim, and the band sits on the crown's foot.
  expect(crown.y + crown.h).toBeCloseTo(brim.y, 9);
  expect(band.y + band.h).toBeCloseTo(brim.y, 9);
});

test("the hat stays below the name tag's baseline, so it never covers a name", () => {
  const { crown } = hatShape(0, 0);
  expect(crown.y).toBeGreaterThan(-NAME_ABOVE + 2);
  // And the name's text, above its baseline, never reaches down into the hat.
  expect(-NAME_ABOVE).toBeLessThan(crown.y);
  expect(-NAME_ABOVE - NAME_ASCENT).toBeLessThan(crown.y);
});

test("drawHat draws exactly hatShape's rects", () => {
  const rects: number[][] = [];
  const ctx = {
    beginPath() {},
    fill() {},
    stroke() {},
    roundRect: (x: number, y: number, w: number, h: number) => void rects.push([x, y, w, h]),
    fillRect: (x: number, y: number, w: number, h: number) => void rects.push([x, y, w, h]),
  } as unknown as CanvasRenderingContext2D;
  drawHat(ctx, 120, 80);
  const { crown, brim, band } = hatShape(120, 80);
  expect(rects).toEqual([crown, brim, band].map((r) => [r.x, r.y, r.w, r.h]));
});
