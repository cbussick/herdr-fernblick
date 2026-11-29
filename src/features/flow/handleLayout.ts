import { Position } from "@xyflow/react";
import { handleSlots } from "../../../packages/pi-live-chat/flowHandles";

const positions = {
  top: Position.Top,
  right: Position.Right,
  bottom: Position.Bottom,
  left: Position.Left,
};
export const handleLayout = handleSlots.map(({ id, side, fraction }) => {
  const horizontal = side === "top" || side === "bottom";
  return {
    id,
    position: positions[side],
    style: horizontal ? { left: `${fraction * 100}%` } : { top: `${fraction * 100}%` },
    x: horizontal ? fraction : Number(side === "right"),
    y: horizontal ? Number(side === "bottom") : fraction,
  };
});
