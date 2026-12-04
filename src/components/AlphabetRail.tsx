import React, { useRef, useState } from 'react';

// Vertical alphabet rail (like a phone's app drawer): on the right edge in RTL, sticky, narrow.
// Tap a letter → jump to that section; drag a finger / the mouse along the rail → follow the letters
// (an empty letter jumps to the nearest section after it). Navigation only — it never types into the
// search box. Keyboard: every available letter is a focusable button.

interface AlphabetRailProps {
  sections: readonly string[];
  available: ReadonlySet<string>;
  active: string | null;
  onJump: (section: string, smooth: boolean) => void;
}

export const AlphabetRail: React.FC<AlphabetRailProps> = ({ sections, available, active, onJump }) => {
  const [dragging, setDragging] = useState<string | null>(null);
  const lastJump = useRef<string | null>(null);

  /** The available section at or after (then before) the letter under the pointer. */
  const resolve = (letter: string | null): string | null => {
    if (!letter) return null;
    const i = sections.indexOf(letter);
    if (i < 0) return null;
    for (let k = i; k < sections.length; k++) if (available.has(sections[k])) return sections[k];
    for (let k = i - 1; k >= 0; k--) if (available.has(sections[k])) return sections[k];
    return null;
  };

  const letterAt = (x: number, y: number): string | null => {
    const el = document.elementFromPoint(x, y) as HTMLElement | null;
    return el?.closest<HTMLElement>('[data-rail-section]')?.dataset.railSection ?? null;
  };

  const jumpTo = (letter: string | null, smooth: boolean) => {
    const target = resolve(letter);
    if (!target || target === lastJump.current) return;
    lastJump.current = target;
    setDragging(target);
    onJump(target, smooth);
  };

  return (
    <nav
      id="members-alphabet-rail"
      aria-label="التنقل الأبجدي بين الأسماء"
      className="sticky top-24 self-start z-10 w-6 sm:w-7 shrink-0 select-none touch-none"
      onPointerDown={(e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        lastJump.current = null;
        jumpTo(letterAt(e.clientX, e.clientY), e.pointerType === 'mouse');
      }}
      onPointerMove={(e) => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
        jumpTo(letterAt(e.clientX, e.clientY), false);
      }}
      onPointerUp={(e) => {
        e.currentTarget.releasePointerCapture(e.pointerId);
        setDragging(null);
      }}
      onPointerCancel={() => setDragging(null)}
    >
      <ol className="flex flex-col items-center rounded-full bg-white/90 border border-stone-200 shadow-2xs py-1 max-h-[calc(100dvh-8rem)] overflow-hidden">
        {sections.map((s) => {
          const enabled = available.has(s);
          const isActive = s === active;
          return (
            <li key={s} className="flex-1 min-h-0 w-full flex">
              <button
                type="button"
                data-rail-section={s}
                aria-label={`الانتقال إلى ${s}`}
                aria-current={isActive ? 'true' : undefined}
                aria-disabled={!enabled}
                tabIndex={enabled ? 0 : -1}
                // Keyboard activation only (pointer input is handled by the rail itself).
                onClick={(e) => {
                  if (e.detail === 0 && enabled) onJump(s, true);
                }}
                className={`w-full min-h-[14px] leading-none flex items-center justify-center font-bold transition rounded-full ${
                  s.length > 1 ? 'text-[8px] sm:text-[9px]' : 'text-[11px] sm:text-[12px]'
                } ${
                  isActive
                    ? 'bg-emerald-700 text-white'
                    : enabled
                    ? 'text-emerald-800 hover:bg-emerald-50'
                    : 'text-stone-300 cursor-default'
                }`}
              >
                {s}
              </button>
            </li>
          );
        })}
      </ol>
      {dragging && (
        <div
          aria-hidden="true"
          className="pointer-events-none fixed top-1/2 -translate-y-1/2 right-12 sm:right-16 w-14 h-14 rounded-2xl bg-emerald-800/90 text-white text-2xl font-bold flex items-center justify-center shadow-lg"
        >
          {dragging}
        </div>
      )}
    </nav>
  );
};
