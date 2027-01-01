import { Position } from '@xyflow/react'
import { placedBox } from './fit-bounds.ts'

const sides = [Position.Top, Position.Right, Position.Bottom, Position.Left]

/** The glyph and handles turn as one element. React Flow still needs the
 * outward direction in canvas coordinates to land the wire on the right
 * edge of the dot and route away from the rotated part. */
export function pinPlacement(
  side: Position,
  width: number,
  height: number,
  rotation: number,
  offset?: number,
  at?: { x: number; y: number },
) {
  const quarter = Math.round(rotation / 90)
  const position = sides[(sides.indexOf(side) + (quarter % 4) + 4) % 4] ?? side
  const left =
    at?.x ?? (side === Position.Left ? 0 : side === Position.Right ? width : (offset ?? width / 2))
  const top =
    at?.y ??
    (side === Position.Top ? 0 : side === Position.Bottom ? height : (offset ?? height / 2))
  return {
    position,
    style: { left, top, right: 'auto', bottom: 'auto', transform: 'translate(-50%, -50%)' },
  }
}

export function symbolBounds(x: number, y: number, w: number, h: number, rotation: number) {
  if (rotation % 180 === 0) return { x, y, w, h }
  if (Math.abs(rotation % 180) === 90) return { x: x + (w - h) / 2, y: y + (h - w) / 2, w: h, h: w }
  return placedBox({ x: -w / 2, y: -h / 2, w, h }, x + w / 2, y + h / 2, rotation)
}
