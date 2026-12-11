import { useEffect, useRef, useState, type RefObject } from "react";

/** Ramyars egen Range Rover Sport: 35 frames ur hans film (bakgrund bortklippt), 960×540 webp, ca 0,8 MB. */
export const CAR_FRAMES = 35;
const src = (i: number) => `/car/chapo-${String(i).padStart(2, "0")}.webp`;
const W = 960;
const H = 540;

/**
 * Snurrbar bil av riktiga bilder. Dra i sidled för att vrida bilen, den gungar sakta av sig själv i vila
 * och följer scrollen. Inga 3D-bibliotek och inga anrop till databasen: bara statiska bilder.
 */
export function CarSpinner({ scrollRef }: { scrollRef?: RefObject<HTMLElement | null> }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const images = useRef<(HTMLImageElement | null)[]>(Array(CAR_FRAMES).fill(null));
  const state = useRef({ pos: 0, target: 0, vel: 0, dragging: false, lastX: 0, lastT: 0, idleSince: 0, swayAt: 0, swayBase: 0, drawn: -1 });
  const [hint, setHint] = useState(true);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let dead = false;
    // Första bilden direkt, resten i bakgrunden.
    const load = (i: number) => new Promise<void>((resolve) => {
      const img = new Image();
      img.decoding = "async";
      img.onload = () => { if (!dead) { images.current[i] = img; state.current.drawn = -1; } resolve(); };
      img.onerror = () => resolve();
      img.src = src(i);
    });
    (async () => {
      await load(0);
      if (dead) return;
      setReady(true);
      const order: number[] = [];
      for (let i = CAR_FRAMES - 1; i > 0; i -= 4) order.push(i);
      for (let i = 0; i < CAR_FRAMES; i++) if (!order.includes(i) && i > 0) order.push(i);
      for (let n = 0; n < order.length; n += 4) await Promise.all(order.slice(n, n + 4).map(load));
    })();
    return () => { dead = true; };
  }, []);

  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const ctx = el.getContext("2d");
    if (!ctx) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const s = state.current;
    s.idleSince = performance.now();
    let raf = 0;

    const nearest = (i: number, dir: number) => {
      for (let k = 0; k < CAR_FRAMES; k++) {
        const j = i + dir * k;
        if (j >= 0 && j < CAR_FRAMES && images.current[j]) return images.current[j];
      }
      return null;
    };
    const draw = () => {
      const f = Math.min(CAR_FRAMES - 1, Math.max(0, s.pos * (CAR_FRAMES - 1)));
      const key = Math.round(f * 50);
      if (key === s.drawn) return;
      s.drawn = key;
      const a = Math.floor(f);
      const b = Math.min(CAR_FRAMES - 1, a + 1);
      const mix = f - a;
      const ia = nearest(a, -1) ?? nearest(a, 1);
      const ib = nearest(b, 1) ?? nearest(b, -1);
      ctx.clearRect(0, 0, W, H);
      if (ia) ctx.drawImage(ia, 0, 0, W, H);
      if (ib && ib !== ia && mix > 0.02) {
        ctx.globalAlpha = mix;
        ctx.drawImage(ib, 0, 0, W, H);
        ctx.globalAlpha = 1;
      }
    };

    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      if (document.hidden) return;
      if (s.dragging) {
        // pos följer fingret via onPointerMove
      } else if (Math.abs(s.vel) > 0.0004) {
        s.target = Math.min(1, Math.max(0, s.target + s.vel));
        s.vel *= 0.93;
        s.idleSince = now;
      } else if (!reduce && now - s.idleSince > 2500) {
        // Mjuk gungning fram och tillbaka över hela det filmade området, utan hopp där den tar vid.
        if (!s.swayAt) {
          s.swayAt = now;
          s.swayBase = Math.acos(1 - 2 * Math.min(1, Math.max(0, s.target)));
        }
        s.target = 0.5 - 0.5 * Math.cos(s.swayBase + ((now - s.swayAt) / 1000) * 0.32);
      }
      if (s.dragging || Math.abs(s.vel) > 0.0004 || now - s.idleSince <= 2500) s.swayAt = 0;
      s.pos += (s.target - s.pos) * (s.dragging ? 0.5 : 0.14);
      draw();
    };
    raf = requestAnimationFrame(tick);

    const scroller = scrollRef?.current;
    const onScroll = () => {
      if (!scroller || s.dragging) return;
      const max = scroller.scrollHeight - scroller.clientHeight;
      if (max > 0 && scroller.scrollTop > 4) {
        s.target = Math.min(1, scroller.scrollTop / max * 1.6);
        s.idleSince = performance.now();
        s.vel = 0;
      }
    };
    scroller?.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      scroller?.removeEventListener("scroll", onScroll);
    };
  }, [scrollRef]);

  const down = (event: React.PointerEvent<HTMLDivElement>) => {
    const s = state.current;
    s.dragging = true;
    s.lastX = event.clientX;
    s.lastT = performance.now();
    s.vel = 0;
    event.currentTarget.setPointerCapture(event.pointerId);
    setHint(false);
  };
  const move = (event: React.PointerEvent<HTMLDivElement>) => {
    const s = state.current;
    if (!s.dragging) return;
    const width = event.currentTarget.getBoundingClientRect().width || 1;
    const dx = (event.clientX - s.lastX) / width;
    // Dra åt höger = bilen vrids mot sidan; en hel skärmbredd täcker ungefär hela området.
    const step = -dx * 1.15;
    s.target = Math.min(1, Math.max(0, s.target + step));
    s.pos = s.target;
    s.vel = step * 0.5;
    s.lastX = event.clientX;
    s.idleSince = performance.now();
  };
  const up = () => {
    const s = state.current;
    s.dragging = false;
    s.idleSince = performance.now();
  };

  return (
    <div className="car-spin" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} role="img" aria-label="Ramyars svarta Range Rover Sport, dra för att snurra">
      <div className="car-box">
        <div className="car-floor" aria-hidden="true" />
        <canvas ref={canvas} width={W} height={H} className={`car-canvas${ready ? " ready" : ""}`} />
      </div>
      <span className={`car-hint${hint ? "" : " gone"}`}>← Dra för att snurra →</span>
    </div>
  );
}
