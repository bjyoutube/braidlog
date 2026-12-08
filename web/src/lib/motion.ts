/**
 * Enter motion for surfaces that appear on demand.
 *
 * Only `transform`/`opacity` is animated so the compositor keeps it at 60fps, and the end state is
 * committed before the animation is torn down so nothing snaps back (the flicker this replaces).
 * `prefers-reduced-motion` skips all of it.
 */

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

/**
 * One-shot enter motion, on `transform`/`opacity` only so the compositor keeps it at 60fps.
 *
 * The last frame matters more than the first: `fill: "both"` holds the end state while the
 * animation finishes, then `commitStyles()` writes that same state into the element's own style
 * before enabling it, so removing the animation cannot snap the element back (the flicker this
 * replaces). `cancel()` afterwards leaves nothing running and no stale inline transform.
 */
export function animateIn(
  el: Element | null,
  opts?: { from?: Keyframe; duration?: number; delay?: number },
): void {
  if (!el || prefersReducedMotion() || typeof (el as HTMLElement).animate !== "function") return;
  const node = el as HTMLElement;
  const anim = node.animate(
    [opts?.from ?? { transform: "translateY(8px) scale(0.99)", opacity: 0 }, { transform: "translateY(0) scale(1)", opacity: 1 }],
    {
      duration: opts?.duration ?? 240,
      delay: opts?.delay ?? 0,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      fill: "both",
    },
  );
  anim.finished
    .then(() => {
      try {
        anim.commitStyles();
      } catch {
        // commitStyles can refuse on a detached node; the end state is still the rendered one.
      }
      anim.cancel();
    })
    .catch(() => {
      /* a cancelled animation is not an error */
    });
}

/**
 * The note pane rises into place. On a phone the old swap was a 220ms sideways nudge that nobody
 * could see; 14px of lift plus a touch of scale over 240ms is unmistakably "this just opened".
 */
export function animateDetailIn(el: Element | null): void {
  animateIn(el, { from: { opacity: 0, transform: "translateY(14px) scale(0.985)" }, duration: 240 });
}

/** Backdrop fade — opacity alone, so a full-screen layer never triggers layout work. */
export function animateFade(el: Element | null, duration = 200): void {
  if (!el || prefersReducedMotion() || typeof (el as HTMLElement).animate !== "function") return;
  const anim = (el as HTMLElement).animate([{ opacity: 0 }, { opacity: 1 }], {
    duration,
    easing: "ease-out",
    fill: "both",
  });
  anim.finished
    .then(() => {
      try {
        anim.commitStyles();
      } catch {
        // Detached node: the rendered state already is the end frame.
      }
      anim.cancel();
    })
    .catch(() => {
      /* a cancelled animation is not an error */
    });
}
