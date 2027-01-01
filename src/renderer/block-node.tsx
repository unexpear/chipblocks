import { Handle, type NodeProps, Position } from '@xyflow/react'
import { type CSSProperties, Fragment, useContext, useId } from 'react'
import { type BlockData, type BlockPort, blockLayout } from './blocks.ts'
import { GateFace, gateLayout } from './gate-symbol.tsx'
import { HealthContext } from './health.ts'
import { pinPlacement, symbolBounds } from './symbol-placement.ts'
import { THEME } from './theme.ts'
import { HelpTip } from './tooltip.tsx'

/**
 * A circuit block on the canvas (S19-v3-67) — ONE node showing its name + its pins, like a chip
 * package: pins sit on the FOUR edges (blockLayout centers them per edge, so they always stay on the
 * perimeter), and power pins are marked +/− in red/blue exactly as a real chip marks its supply pins.
 * The real parts live inside (double-click to descend); the solver always works on those, never the box.
 */

const POS: Record<BlockPort['side'], Position> = {
  left: Position.Left,
  right: Position.Right,
  top: Position.Top,
  bottom: Position.Bottom,
}

/** A power pin's colour + marker; a signal pin is a neutral dot with no marker (no false polarity). */
function pinLook(kind: BlockPort['kind']): { color: string; glyph: string } {
  if (kind === 'power_positive') return { color: THEME.statusDanger, glyph: '+' }
  if (kind === 'power_negative') return { color: THEME.accentBlueDeep, glyph: '−' }
  return { color: THEME.textMuted, glyph: '' }
}

/** The pin's label position just INSIDE the box, next to its handle on whichever edge it's on. */
function labelStyle(side: BlockPort['side'], coord: number): CSSProperties {
  if (side === 'left') return { left: 5, top: coord, transform: 'translateY(-50%)' }
  if (side === 'right')
    return { right: 5, top: coord, transform: 'translateY(-50%)', textAlign: 'right' }
  if (side === 'top') return { top: 4, left: coord, transform: 'translateX(-50%)' }
  return { bottom: 4, left: coord, transform: 'translateX(-50%)' }
}

const SEGMENT_ORDER = ['a', 'b', 'c', 'd', 'e', 'f', 'g'] as const
type SegGeom = { l: number; r: number; t: number; m: number; b: number; p: number }
/** Each segment's two endpoints in the digit box (l/r/t/m/b edges, p = corner inset). */
const SEG_LINE: Record<
  (typeof SEGMENT_ORDER)[number],
  (g: SegGeom) => [number, number, number, number]
> = {
  a: ({ l, r, t, p }) => [l + p, t, r - p, t],
  b: ({ r, t, m, p }) => [r, t + p, r, m - p],
  c: ({ r, m, b, p }) => [r, m + p, r, b - p],
  d: ({ l, r, b, p }) => [l + p, b, r - p, b],
  e: ({ l, m, b, p }) => [l, m + p, l, b - p],
  f: ({ l, t, m, p }) => [l, t + p, l, m - p],
  g: ({ l, r, m, p }) => [l + p, m, r - p, m],
}

type LitSeg = { on: boolean; color: string; brightness?: number }

/**
 * Three figure-8 digits side by side, each segment lit from its real LED's solved state — plus a
 * decimal point + comma between every pair (the comma is the point with a tail), each its own LED.
 * Exactly the single-digit face, three across; the box has an intrinsic wide size so it isn't squeezed.
 */
function MultiDigitFace({
  width,
  height,
  digits,
  seps,
}: {
  width: number
  height: number
  digits: Record<string, LitSeg>[]
  seps: { dp: LitSeg; comma: LitSeg }[]
}) {
  const colW = width / digits.length
  const dw = colW * 0.42
  const dh = height * 0.62
  const t = (height - dh) / 2
  const baseY = t + dh
  const stroke = Math.max(2.5, dw * 0.14)
  const dotR = Math.max(2, stroke * 0.62)
  const off = THEME.borderStrong
  const glow = (color: string) => ({ filter: `drop-shadow(0 0 3px ${color})` })
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: decorative digit face, hidden from the accessibility tree
    <svg
      aria-hidden
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}
    >
      {digits.map((segs, d) => {
        const l = colW * d + colW / 2 - dw / 2
        const geom: SegGeom = {
          l,
          r: l + dw,
          t,
          m: t + dh / 2,
          b: baseY,
          p: Math.min(dw, dh) * 0.07,
        }
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: the three digit positions are fixed and ordered
          <Fragment key={`dig-${d}`}>
            {SEGMENT_ORDER.map((seg) => {
              const [x1, y1, x2, y2] = SEG_LINE[seg](geom)
              const on = segs[seg]?.on === true
              const color = segs[seg]?.color ?? THEME.statusDanger
              return (
                <line
                  key={seg}
                  x1={x1}
                  y1={y1}
                  x2={x2}
                  y2={y2}
                  stroke={on ? color : off}
                  strokeWidth={stroke}
                  strokeLinecap="round"
                  opacity={on ? 1 : 0.4}
                  style={on ? glow(color) : undefined}
                />
              )
            })}
          </Fragment>
        )
      })}
      {seps.map((sep, s) => {
        const sepX = colW * s + colW / 2 + dw / 2 + dotR + 3
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: the two separator slots are fixed and ordered
          <Fragment key={`sep-${s}`}>
            <circle
              cx={sepX}
              cy={baseY}
              r={dotR}
              fill={sep.dp.on ? sep.dp.color : off}
              opacity={sep.dp.on ? 1 : 0.18}
              style={sep.dp.on ? glow(sep.dp.color) : undefined}
            />
            <circle
              cx={sepX}
              cy={baseY}
              r={dotR}
              fill={sep.comma.on ? sep.comma.color : off}
              opacity={sep.comma.on ? 1 : 0.18}
              style={sep.comma.on ? glow(sep.comma.color) : undefined}
            />
            <path
              d={`M ${sepX + dotR * 0.5} ${baseY + dotR * 0.4} Q ${sepX} ${baseY + dotR * 2.4} ${sepX - dotR * 1.1} ${baseY + dotR * 3}`}
              stroke={sep.comma.on ? sep.comma.color : off}
              strokeWidth={dotR * 0.9}
              strokeLinecap="round"
              fill="none"
              opacity={sep.comma.on ? 1 : 0.18}
              style={sep.comma.on ? glow(sep.comma.color) : undefined}
            />
          </Fragment>
        )
      })}
    </svg>
  )
}

/** The figure-8 face of a seven-segment display: each segment lit in its LED's real colour, or dim. */
function SevenSegmentFace({
  width,
  height,
  segments,
}: {
  width: number
  height: number
  segments: Record<string, { on: boolean; color: string }>
}) {
  const dw = width * 0.42
  const dh = height * 0.74
  const l = (width - dw) / 2
  const t = (height - dh) / 2
  const geom: SegGeom = { l, r: l + dw, t, m: t + dh / 2, b: t + dh, p: Math.min(dw, dh) * 0.07 }
  const stroke = Math.max(3, dw * 0.13)
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: decorative digit face, hidden from the accessibility tree
    <svg
      aria-hidden
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}
    >
      {SEGMENT_ORDER.map((seg) => {
        const [x1, y1, x2, y2] = SEG_LINE[seg](geom)
        const on = segments[seg]?.on === true
        const color = segments[seg]?.color ?? THEME.statusDanger
        return (
          <line
            key={seg}
            x1={x1}
            y1={y1}
            x2={x2}
            y2={y2}
            stroke={on ? color : THEME.borderStrong}
            strokeWidth={stroke}
            strokeLinecap="round"
            opacity={on ? 1 : 0.5}
            style={on ? { filter: `drop-shadow(0 0 3px ${color})` } : undefined}
          />
        )
      })}
    </svg>
  )
}

/** A dot-matrix LED screen face — a grid of dots, each lit in its real LED's colour or dim. */
function DotMatrixFace({
  width,
  height,
  matrix,
}: {
  width: number
  height: number
  matrix: LitSeg[][]
}) {
  const bloomId = useId()
  const rows = matrix.length
  const cols = matrix[0]?.length ?? 1
  const cell = Math.min(width / cols, height / rows)
  const coreR = Math.max(1.3, cell * 0.34)
  const glowR = Math.max(2, cell * 0.58)
  const blur = Math.max(0.7, cell * 0.26)
  // Split once into lit / unlit pixels so every layer (off-dots, glow, core) maps a data array keyed by
  // each pixel's stable {ri, ci} grid coordinate, not the raw map index.
  const cells = matrix.flatMap((row, ri) => row.map((px, ci) => ({ px, ri, ci })))
  const lit = cells.filter((p) => p.px.on)
  const unlit = cells.filter((p) => !p.px.on)
  const cx = (ci: number) => width / 2 + cell * (ci + 0.5 - cols / 2)
  const cy = (ri: number) => height / 2 + cell * (ri + 0.5 - rows / 2)
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: decorative LED-grid face, hidden from the accessibility tree
    <svg
      aria-hidden
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}
    >
      <defs>
        {/* Bloom — a real LED screen's pixels glow as soft points whose halos overlap and blend, so the
            picture reads smooth instead of as hard dots. The blur reaches into neighbouring cells. */}
        <filter id={bloomId} x="-30%" y="-30%" width="160%" height="160%">
          <feGaussianBlur stdDeviation={blur} />
        </filter>
      </defs>
      {/* Unlit pixels: faint dark dots, so the panel still reads as a screen where it's dark. */}
      {unlit.map(({ ri, ci }) => (
        <circle
          key={`off-${ri}-${ci}`}
          cx={cx(ci)}
          cy={cy(ri)}
          r={coreR * 0.78}
          fill={THEME.borderStrong}
          opacity={0.55}
        />
      ))}
      {/* Glow layer: each lit pixel's halo, blurred so adjacent pixels melt together into a smooth image
          (a dim pixel carries a darker colour, so its bloom is fainter — the grey levels show through). */}
      <g filter={`url(#${bloomId})`}>
        {lit.map(({ px, ri, ci }) => (
          <circle
            key={`glow-${ri}-${ci}`}
            cx={cx(ci)}
            cy={cy(ri)}
            r={glowR}
            fill={px.color}
            opacity={0.8}
          />
        ))}
      </g>
      {/* Core layer: the bright, defined pixel centre sitting on top of its own halo. */}
      {lit.map(({ px, ri, ci }) => (
        <circle key={`core-${ri}-${ci}`} cx={cx(ci)} cy={cy(ri)} r={coreR} fill={px.color} />
      ))}
    </svg>
  )
}

/** A tiny standalone separator face — a decimal point and a comma LED, sitting in their own small block
 *  between calculator digits. Shows at most one (the calculator lights either the dp or the comma). */
function SeparatorFace({
  width,
  height,
  dp,
  comma,
}: {
  width: number
  height: number
  dp: LitSeg
  comma: LitSeg
}) {
  const cx = width / 2
  const cy = height * 0.74
  const r = Math.max(2.5, Math.min(width, height) * 0.16)
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: decorative separator face, hidden from the accessibility tree
    <svg
      aria-hidden
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}
    >
      {dp.on && (
        <circle
          cx={cx}
          cy={cy}
          r={r}
          fill={dp.color}
          style={{ filter: `drop-shadow(0 0 3px ${dp.color})` }}
        />
      )}
      {comma.on && (
        <>
          <circle cx={cx} cy={cy} r={r} fill={comma.color} />
          <path
            d={`M ${cx} ${cy} L ${cx - r} ${cy + r * 2.4}`}
            stroke={comma.color}
            strokeWidth={r}
            strokeLinecap="round"
            style={{ filter: `drop-shadow(0 0 3px ${comma.color})` }}
          />
        </>
      )}
    </svg>
  )
}

export function BlockNode({ id, data }: NodeProps) {
  const block = (data as { block?: BlockData }).block
  // Why this block must not be believed, if it was read out of an FPGA chip file and the reader could not stand
  // behind it. It rides on the node, is saved with the circuit, and comes back when the file is reopened.
  const caveat = (data as { caveat?: string }).caveat
  const healthMap = useContext(HealthContext)
  const health = healthMap.get(id)
  if (!block) return null
  // A logic gate wears its standard symbol (canonical pin layout); every other block keeps the box layout.
  const { width, height, placed } = block.symbol
    ? gateLayout(block.ports)
    : blockLayout(block.ports, block.size)
  const rotation =
    typeof data.rotation === 'number' && Number.isFinite(data.rotation) ? data.rotation : 0
  const box = symbolBounds(0, 0, width, height, rotation)
  const turn = ((rotation % 360) + 360) % 360
  const flipText = turn === 90 || turn === 180
  const sideNames = placed.some(
    ({ port, side }) => (side === 'left' || side === 'right') && (port.kind || port.name),
  )
  // A seven-segment display reads its inner LEDs' solved lit-state (namespaced after flatten).
  const readSeg = (key: string): LitSeg => {
    const h = healthMap.get(key)
    return {
      on: h?.lit === true,
      color: h?.glow ?? THEME.statusDanger,
      brightness: h?.brightness ?? 1,
    }
  }
  const ledPrefix = block.ledPath ? `${block.ledPath}.` : ''
  const segments: Record<string, LitSeg> | null =
    block.display === 'seven_segment'
      ? Object.fromEntries(
          SEGMENT_ORDER.map((seg) => [seg, readSeg(`${id}.${ledPrefix}led_${seg}`)]),
        )
      : null
  // A standalone separator module (display='separator') — a decimal point + a comma LED, drawn between
  // calculator digits so the point/comma sit in their own small block, not crammed onto a digit.
  const sep: { dp: LitSeg; comma: LitSeg } | null =
    block.display === 'separator'
      ? { dp: readSeg(`${id}.led_dp`), comma: readSeg(`${id}.led_comma`) }
      : null
  // A dot-matrix LED screen (display='dot_matrix') — read each pixel's inner LED lit-state into a grid.
  // A full-colour pixel = three subpixel LEDs (r/g/b); its shown colour is the ADDITIVE mix of the lit
  // ones (R+G = yellow, all three = white), exactly how an RGB pixel works.
  const parseRgb = (s: string): [number, number, number] => {
    const m = /(\d+)\D+(\d+)\D+(\d+)/.exec(s)
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [200, 60, 60]
  }
  // A pixel's shown colour folds in each LED's BRIGHTNESS (from its real forward current), so a dimly-
  // driven pixel reads as a darker dot — true grey/shaded levels, not just on/off. An RGB pixel ADDS its
  // three brightness-weighted subpixels (R+G = yellow, all three = white; a dim red + bright green leans
  // green). At full drive every brightness is 1, so a solid display looks exactly as before.
  const toLit = (subs: LitSeg[]): LitSeg => {
    let R = 0
    let G = 0
    let B = 0
    let any = false
    for (const s of subs) {
      const k = s.on ? (s.brightness ?? 1) : 0
      const [r, g, b] = parseRgb(s.color)
      R += r * k
      G += g * k
      B += b * k
      if (s.on) any = true
    }
    return {
      on: any,
      color: `rgb(${Math.round(Math.min(255, R))}, ${Math.round(Math.min(255, G))}, ${Math.round(Math.min(255, B))})`,
    }
  }
  // A scanned multiplexed display hands its persistence-of-vision picture straight on the node data
  // (data.povImage) — the real scanner+matrix co-sim result — so the face draws the WHOLE image at once,
  // not the single row a static solve would light.
  const povImage = (data as { povImage?: readonly (readonly boolean[])[] }).povImage
  const matrix: LitSeg[][] | null =
    povImage !== undefined && (block.display === 'dot_matrix' || block.display === 'dot_matrix_rgb')
      ? povImage.map((row) => row.map((on) => ({ on, color: 'rgb(255, 64, 64)', brightness: 1 })))
      : block.display === 'dot_matrix'
        ? Array.from({ length: block.rows ?? 7 }, (_, r) =>
            Array.from({ length: block.cols ?? 5 }, (_, c) =>
              toLit([readSeg(`${id}.led_${r}_${c}`)]),
            ),
          )
        : block.display === 'dot_matrix_rgb'
          ? Array.from({ length: block.rows ?? 7 }, (_, r) =>
              Array.from({ length: block.cols ?? 7 }, (_, c) =>
                toLit(['r', 'g', 'b'].map((ch) => readSeg(`${id}.led_${r}_${c}_${ch}`))),
              ),
            )
          : null
  // The multi-digit display reads N×7 segments plus a point + comma between each adjacent pair — N from
  // the block's own `digits`, so any size renders from the one face.
  const digitCount = block.display === 'seven_segment_multi' ? (block.digits ?? 3) : 0
  const digitsMulti: Record<string, LitSeg>[] | null =
    digitCount > 0
      ? Array.from({ length: digitCount }, (_, d) =>
          // each digit is a bare display sub-block `digit<d>`, so its LEDs live one level down
          Object.fromEntries(
            SEGMENT_ORDER.map((seg) => [seg, readSeg(`${id}.digit${d}.led_${seg}`)]),
          ),
        )
      : null
  const sepsMulti: { dp: LitSeg; comma: LitSeg }[] | null =
    digitCount > 1
      ? Array.from({ length: digitCount - 1 }, (_, s) => ({
          dp: readSeg(`${id}.led_dp_${s}`),
          comma: readSeg(`${id}.led_comma_${s}`),
        }))
      : null
  return (
    <HelpTip
      helpId="block.body"
      name={block.name}
      detail={
        caveat
          ? `${caveat} ${block.nodes.length} parts inside, ${block.ports.length} pins.`
          : `${block.nodes.length} parts inside, ${block.ports.length} pins.`
      }
    >
      <div
        className={health?.failed ? 'cb-shake' : undefined}
        data-caveat={caveat ?? undefined}
        style={{ position: 'relative', width, height, fontFamily: 'system-ui, sans-serif' }}
      >
        {health?.failed ? <div className="cb-danger" /> : null}
        <div
          data-symbol-face=""
          style={{ position: 'absolute', inset: 0, transform: `rotate(${rotation}deg)` }}
        >
          {caveat ? (
            <div
              style={{
                position: 'absolute',
                top: -9,
                right: -7,
                zIndex: 2,
                fontSize: 12,
                lineHeight: 1,
                color: THEME.statusWarn,
                textShadow: `0 0 3px ${THEME.surfaceDeep}`,
                pointerEvents: 'none',
              }}
            >
              ⚠
            </div>
          ) : null}
          <div
            style={{
              position: 'absolute',
              inset: 0,
              border: block.symbol
                ? 'none'
                : health?.failed
                  ? `1.5px solid ${THEME.statusDanger}`
                  : health?.warned
                    ? `1.5px solid ${THEME.statusWarn}`
                    : `1.5px solid ${THEME.textMuted}`,
              borderRadius: 6,
              background: block.symbol ? 'transparent' : THEME.surfacePanel,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            {block.symbol ? (
              <GateFace
                symbol={block.symbol}
                inputCoords={placed.filter((p) => p.side === 'left').map((p) => p.coord)}
                stroke={
                  health?.failed
                    ? THEME.statusDanger
                    : health?.warned
                      ? THEME.statusWarn
                      : THEME.textPrimary
                }
              />
            ) : digitsMulti && sepsMulti ? (
              <MultiDigitFace width={width} height={height} digits={digitsMulti} seps={sepsMulti} />
            ) : segments ? (
              <SevenSegmentFace width={width} height={height} segments={segments} />
            ) : sep ? (
              <SeparatorFace width={width} height={height} dp={sep.dp} comma={sep.comma} />
            ) : matrix ? (
              <DotMatrixFace width={width} height={height} matrix={matrix} />
            ) : (
              <span
                style={{
                  color: THEME.textBright,
                  fontSize: 11,
                  fontWeight: 700,
                  maxWidth: Math.max(24, width - (sideNames ? 54 : 12)),
                  display: '-webkit-box',
                  WebkitLineClamp: Math.max(1, Math.floor((height - 16) / 12)),
                  WebkitBoxOrient: 'vertical',
                  textAlign: 'center',
                  overflow: 'hidden',
                  overflowWrap: 'anywhere',
                  lineHeight: '12px',
                  transform: flipText ? 'rotate(180deg)' : undefined,
                }}
              >
                {block.name}
              </span>
            )}
          </div>
          {placed.map(({ port, side, coord }) => {
            const gatePower = block.symbol && (port.id === 'v_dd' || port.id === 'gnd')
            const kind =
              port.kind ??
              (gatePower ? (port.id === 'v_dd' ? 'power_positive' : 'power_negative') : undefined)
            const look = pinLook(kind)
            const handle = pinPlacement(POS[side], width, height, rotation, coord)
            const polarity =
              kind === 'power_positive'
                ? ' (+ power)'
                : kind === 'power_negative'
                  ? ' (− power)'
                  : ''
            const text = gatePower
              ? port.name || port.label
              : `${look.glyph}${look.glyph && port.name ? ' ' : ''}${port.name ?? ''}`
            // a gate wears only its power labels (V+/GND); the shape itself names the in/out pins
            const showLabel = !block.symbol || port.id === 'v_dd' || port.id === 'gnd'
            return (
              <Fragment key={port.id}>
                <HelpTip
                  helpId="block.pin"
                  name={`${port.name ?? port.label}${polarity}`}
                  detail={`This pin is the internal terminal ${port.label}.`}
                >
                  <Handle
                    id={port.id}
                    type="source"
                    position={handle.position}
                    onPointerEnter={(event) => event.stopPropagation()}
                    onMouseEnter={(event) => event.stopPropagation()}
                    style={{
                      ...handle.style,
                      background: look.color,
                      width: 9,
                      height: 9,
                    }}
                  />
                </HelpTip>
                {text && showLabel ? (
                  <div
                    style={{
                      position: 'absolute',
                      ...(gatePower ? { left: coord + 6, [side]: 0 } : labelStyle(side, coord)),
                      fontSize: 8,
                      fontWeight: 600,
                      maxWidth: gatePower ? 30 : side === 'top' || side === 'bottom' ? 17 : 21,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      lineHeight: 1.1,
                      color: look.color,
                      whiteSpace: 'nowrap',
                      pointerEvents: 'none',
                    }}
                  >
                    <span
                      style={{
                        display: 'block',
                        transform: flipText ? 'rotate(180deg)' : undefined,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {text}
                    </span>
                  </div>
                ) : null}
              </Fragment>
            )
          })}
        </div>
        <div
          style={{
            position: 'absolute',
            top: box.y + box.h + 6,
            left: '50%',
            transform: 'translateX(-50%)',
            color: THEME.textMuted,
            fontSize: 9,
            whiteSpace: 'nowrap',
            pointerEvents: 'none',
          }}
        >
          {String((data as { label?: string }).label ?? id)}
          {health?.failed ? (
            <span title={health.note} style={{ marginLeft: 5 }}>
              💥
            </span>
          ) : health?.warned ? (
            <span title={health.note} style={{ marginLeft: 5 }}>
              ⚠️
            </span>
          ) : null}
        </div>
      </div>
    </HelpTip>
  )
}
