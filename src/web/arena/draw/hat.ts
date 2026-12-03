// The hat a player unlocks with bug coins (owner ruling, 2026-12-02): a small top hat drawn in
// code on top of the robot, upright whichever way it aims, between the body and the name tag.
import { PLAYER_RADIUS } from "../../../shared/arena/constants";

/** The brim's bottom edge, above the robot's centre, world units: it sits just into the body's top. */
export const HAT_SEAT = PLAYER_RADIUS * 0.8;
export const BRIM_W = PLAYER_RADIUS * 1.5;
export const BRIM_H = 2.5;
export const CROWN_W = PLAYER_RADIUS * 0.95;
export const CROWN_H = 9;
/** The band round the crown, just above the brim. */
export const BAND_H = 2;
const HAT_COLOUR = "#1b1d2b";
const HAT_RIM = "rgba(255,255,255,0.55)";
const BAND_COLOUR = "#ffcf4a";

export type Rect = { x: number; y: number; w: number; h: number };
export type HatShape = { brim: Rect; crown: Rect; band: Rect };

/** Where the hat's parts go for a robot at (x, y), world units (y grows down). */
export function hatShape(x: number, y: number): HatShape {
  const brimTop = y - HAT_SEAT - BRIM_H;
  const crownTop = brimTop - CROWN_H;
  return {
    brim: { x: x - BRIM_W / 2, y: brimTop, w: BRIM_W, h: BRIM_H },
    crown: { x: x - CROWN_W / 2, y: crownTop, w: CROWN_W, h: CROWN_H },
    band: { x: x - CROWN_W / 2, y: brimTop - BAND_H, w: CROWN_W, h: BAND_H },
  };
}

/**
 * Draws the hat over a robot at (x, y): the same geometry as hatShape (tested there), computed
 * inline so the frame loop allocates nothing.
 */
export function drawHat(ctx: CanvasRenderingContext2D, x: number, y: number): void {
  const brimTop = y - HAT_SEAT - BRIM_H;
  ctx.fillStyle = HAT_COLOUR;
  ctx.strokeStyle = HAT_RIM;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.roundRect(x - CROWN_W / 2, brimTop - CROWN_H, CROWN_W, CROWN_H, 1.5);
  ctx.roundRect(x - BRIM_W / 2, brimTop, BRIM_W, BRIM_H, BRIM_H / 2);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = BAND_COLOUR;
  ctx.fillRect(x - CROWN_W / 2, brimTop - BAND_H, CROWN_W, BAND_H);
}
