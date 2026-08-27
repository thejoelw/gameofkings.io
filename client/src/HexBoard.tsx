import { allCells, type Board, CORNERS } from '@gok/engine';

const POLYGON = CORNERS.map(({ x, y }) => `${x},${y}`).join(' ');

/**
 * Renders board topology straight from the engine. Deliberately dumb for now — no
 * pieces, no interaction. Phase 3 grows this into the real board, including the bow-ray
 * affordance the old client never had.
 */
export default function HexBoard({
  board,
  className,
}: {
  board: Board;
  className?: string;
}) {
  // The outermost cell centre plus one cell of margin.
  const extent = (board.radius + 1) * Math.sqrt(3);

  return (
    <svg
      className={className}
      viewBox={`${-extent} ${-extent} ${extent * 2} ${extent * 2}`}
      xmlns='http://www.w3.org/2000/svg'
      role='img'
      aria-label={`Hex board of radius ${board.radius}, ${board.size} cells`}
    >
      {allCells(board).map((i) => (
        <polygon
          key={i}
          points={POLYGON}
          transform={`translate(${board.xy[i * 2]} ${board.xy[i * 2 + 1]})`}
          className='fill-neutral-200 stroke-neutral-400'
          strokeWidth={0.06}
        />
      ))}
    </svg>
  );
}
