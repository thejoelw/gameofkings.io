import { useEffect, useState } from 'react';

import { getBoard } from '@gok/engine';

import HexBoard from './HexBoard.tsx';

type Health = { ok: boolean; protocol: number; uptimeMs: number };

/**
 * Phase 0 scaffold. It exists to prove three things end to end before Phase 1 starts:
 * the engine compiles in the browser from the same source the server uses, Tailwind is
 * wired up, and the dev proxy reaches the Deno process.
 */
export default function App() {
  const [radius, setRadius] = useState(4);
  const [health, setHealth] = useState<Health | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/health')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((data) => !cancelled && setHealth(data))
      .catch((err) => !cancelled && setHealthError(String(err.message ?? err)));
    return () => {
      cancelled = true;
    };
  }, []);

  const board = getBoard(radius);

  return (
    <div className='flex h-full flex-col bg-neutral-50 text-neutral-900'>
      <header className='flex items-center gap-4 border-b border-neutral-200 bg-white px-4 py-3'>
        <h1 className='text-lg font-semibold tracking-tight'>Game of Kings</h1>
        <span className='rounded bg-neutral-100 px-2 py-0.5 font-mono text-xs text-neutral-500'>
          phase 0 scaffold
        </span>

        <div className='ml-auto flex items-center gap-2'>
          <label htmlFor='radius' className='text-sm text-neutral-500'>
            Radius
          </label>
          <select
            id='radius'
            className='rounded border border-neutral-300 bg-white px-2 py-1 text-sm'
            value={radius}
            onChange={(e) => setRadius(Number(e.target.value))}
          >
            {[2, 3, 4, 5, 6].map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </div>
      </header>

      <main className='flex min-h-0 flex-1 flex-col items-center justify-center gap-4 p-4'>
        <HexBoard board={board} className='max-h-[70vh] w-full max-w-2xl' />

        <p className='font-mono text-xs text-neutral-500'>
          radius {board.radius} &middot; {board.size} cells
        </p>
      </main>

      <footer className='border-t border-neutral-200 bg-white px-4 py-2 font-mono text-xs'>
        {health && (
          <span className='text-emerald-700'>
            server ok &middot; protocol v{health.protocol}
          </span>
        )}
        {healthError && (
          <span className='text-neutral-500'>
            server unreachable ({healthError}) &mdash; run{' '}
            <code className='text-neutral-700'>deno task dev:server</code>
          </span>
        )}
        {!health && !healthError && (
          <span className='text-neutral-400'>checking server&hellip;</span>
        )}
      </footer>
    </div>
  );
}
