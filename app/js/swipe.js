// Drag a card: right = like, left = dislike, up = superlike, down = ignore. Tap = onTap.
const THRESHOLD = 100;

export function attachSwipe(card, { onDecision, onTap }) {
  let sx = 0, sy = 0, dx = 0, dy = 0, dragging = false, moved = false;
  const stamps = {
    like: card.querySelector(".stamp.like"),
    dislike: card.querySelector(".stamp.dislike"),
    superlike: card.querySelector(".stamp.superlike"),
    ignore: card.querySelector(".stamp.ignore"),
  };

  const direction = () => {
    if (dy < -THRESHOLD && Math.abs(dy) > Math.abs(dx)) return "superlike";
    if (dy > THRESHOLD && Math.abs(dy) > Math.abs(dx)) return "ignore";
    if (dx > THRESHOLD) return "like";
    if (dx < -THRESHOLD) return "dislike";
    return null;
  };

  const paint = () => {
    card.style.transform = `translate(${dx}px, ${dy}px) rotate(${dx / 20}deg)`;
    const vert = Math.abs(dy) > Math.abs(dx);
    const up = dy < 0 && vert, down = dy > 0 && vert;
    stamps.like.style.opacity = !vert && dx > 0 ? Math.min(dx / THRESHOLD, 1) : 0;
    stamps.dislike.style.opacity = !vert && dx < 0 ? Math.min(-dx / THRESHOLD, 1) : 0;
    stamps.superlike.style.opacity = up ? Math.min(-dy / THRESHOLD, 1) : 0;
    stamps.ignore.style.opacity = down ? Math.min(dy / THRESHOLD, 1) : 0;
  };

  card.addEventListener("pointerdown", (e) => {
    dragging = true; moved = false; sx = e.clientX; sy = e.clientY; dx = dy = 0;
    card.setPointerCapture(e.pointerId);
    card.style.transition = "none";
  });
  card.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    dx = e.clientX - sx; dy = e.clientY - sy;
    if (Math.abs(dx) + Math.abs(dy) > 6) moved = true;
    paint();
  });
  const end = () => {
    if (!dragging) return;
    dragging = false;
    const dir = direction();
    if (dir) return fling(card, dir, dx, dy, () => onDecision(dir));
    card.style.transition = "transform .2s";
    dx = dy = 0; paint();
    if (!moved) onTap?.();
  };
  card.addEventListener("pointerup", end);
  card.addEventListener("pointercancel", end);
}

/** Animate card off-screen, then call done. Also used by buttons/keys. */
export function fling(card, dir, fromX = 0, fromY = 0, done) {
  const tx = dir === "like" ? 600 : dir === "dislike" ? -600 : fromX;
  const ty = dir === "superlike" ? -700 : dir === "ignore" ? 700 : fromY;
  // the cards stacked behind slide forward while this one leaves, so the next paper is already in place
  card.parentElement?.querySelectorAll(".card.behind").forEach((c) => c.classList.add("promote"));
  card.style.transition = "transform .25s ease-out, opacity .25s";
  card.style.transform = `translate(${tx}px, ${ty}px) rotate(${tx / 20}deg)`;
  card.style.opacity = 0;
  card.style.pointerEvents = "none";
  setTimeout(done, 230);
}
