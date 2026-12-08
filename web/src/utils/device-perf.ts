export type PerfTier = 'high' | 'balanced' | 'low';
export type PerfMode = 'auto' | 'high' | 'low';

interface NavigatorWithDeviceInfo extends Navigator {
  deviceMemory?: number;
  connection?: {
    saveData?: boolean;
    effectiveType?: string;
  };
}

let cachedBackdropFilterSupport: boolean | null = null;

export function supportsBackdropFilter(): boolean {
  if (cachedBackdropFilterSupport !== null) return cachedBackdropFilterSupport;
  if (typeof CSS === 'undefined' || typeof CSS.supports !== 'function') {
    cachedBackdropFilterSupport = false;
    return false;
  }
  cachedBackdropFilterSupport =
    CSS.supports('backdrop-filter', 'blur(2px)') ||
    CSS.supports('-webkit-backdrop-filter', 'blur(2px)');
  return cachedBackdropFilterSupport;
}

export function prefersReducedMotionMedia(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function prefersReducedTransparencyMedia(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return (
    window.matchMedia('(prefers-reduced-transparency: reduce)').matches ||
    window.matchMedia('(prefers-contrast: more)').matches
  );
}

/**
 * Detect initial device performance tier using non-blocking hardware & system signals:
 * - CPU logical cores (`hardwareConcurrency`)
 * - Device RAM (`deviceMemory`, Chromium)
 * - Data saver mode (`connection.saveData`)
 * - Backdrop-filter GPU compositing capability
 */
export function detectHardwarePerfTier(): PerfTier {
  if (typeof navigator === 'undefined') return 'high';
  const nav = navigator as NavigatorWithDeviceInfo;

  if (nav.connection?.saveData) return 'low';
  if (!supportsBackdropFilter()) return 'low';

  const cores = typeof nav.hardwareConcurrency === 'number' ? nav.hardwareConcurrency : 4;
  const memory = typeof nav.deviceMemory === 'number' ? nav.deviceMemory : undefined;

  if (cores <= 2 || (memory !== undefined && memory <= 2)) {
    return 'low';
  }
  if (cores <= 4 || (memory !== undefined && memory <= 4)) {
    return 'balanced';
  }
  return 'high';
}

/**
 * Lightweight 1.2s rAF frame-rate probe run once after page load in `auto` mode.
 * If sustained average FPS falls below 38fps (e.g. software GPU / heavy throttling),
 * invokes `onDowngrade` so Liquid Glass & heavy animations gracefully step down.
 */
export function startRuntimeFpsProbe(onDowngrade: () => void): () => void {
  if (
    typeof window === 'undefined' ||
    typeof document === 'undefined' ||
    typeof requestAnimationFrame !== 'function' ||
    document.hidden
  ) {
    return () => {};
  }

  let rafId = 0;
  let cancelled = false;
  let frames = 0;
  let startTs = 0;

  const onVis = () => {
    if (document.hidden) {
      cancel();
    }
  };

  function cancel() {
    if (cancelled) return;
    cancelled = true;
    if (rafId) cancelAnimationFrame(rafId);
    document.removeEventListener('visibilitychange', onVis);
  }

  function step(ts: number) {
    if (cancelled) return;
    if (document.hidden) {
      cancel();
      return;
    }
    if (!startTs) {
      startTs = ts;
    } else {
      frames += 1;
      const elapsed = ts - startTs;
      if (elapsed >= 1200) {
        const fps = (frames * 1000) / elapsed;
        cancel();
        if (fps < 38) {
          onDowngrade();
        }
        return;
      }
    }
    rafId = requestAnimationFrame(step);
  }

  document.addEventListener('visibilitychange', onVis);
  const timerId = window.setTimeout(() => {
    if (cancelled) return;
    if (document.hidden) {
      cancel();
      return;
    }
    rafId = requestAnimationFrame(step);
  }, 600);

  return () => {
    window.clearTimeout(timerId);
    cancel();
  };
}
