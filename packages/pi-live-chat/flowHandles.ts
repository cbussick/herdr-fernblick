import { z } from "zod";

export const handleSides = ["top", "right", "bottom", "left"] as const;
export type HandleSide = (typeof handleSides)[number];

// Fractions run left to right or top to bottom. Bare side IDs are the original midpoints.
export const handleSlots = handleSides.flatMap((side) => [
  { id: side, side, fraction: 0.5 },
  { id: `${side}-25` as const, side, fraction: 0.25 },
  { id: `${side}-75` as const, side, fraction: 0.75 },
]);
export const flowHandleSchema = z.enum(handleSlots.map(({ id }) => id));
