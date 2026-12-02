// Shared open/close for <dialog>s (Settings, market pop-up). CSS owns the motion via
// .is-open / .is-closing (transitions-dev "modal" and "panel reveal"); this only sequences it:
// close plays the exit, then really closes once it has finished.
const reduced = matchMedia("(prefers-reduced-motion: reduce)");

export function openDialog(dlg) {
  dlg.classList.remove("is-closing");
  if (!dlg.open) dlg.showModal();
  requestAnimationFrame(() => dlg.classList.add("is-open"));
}

export function closeDialog(dlg, ms = 150) {
  if (!dlg.open || dlg.classList.contains("is-closing")) return;
  dlg.classList.remove("is-open");
  dlg.classList.add("is-closing");
  setTimeout(() => { dlg.close(); dlg.classList.remove("is-closing"); }, reduced.matches ? 0 : ms);
}

// Esc and a tap on the backdrop close with the exit animation. `ms` gives the exit length.
export function wireDialog(dlg, ms = () => 150) {
  dlg.addEventListener("cancel", (e) => { e.preventDefault(); closeDialog(dlg, ms()); });
  dlg.addEventListener("click", (e) => {
    if (e.target !== dlg) return;
    const r = dlg.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) closeDialog(dlg, ms());
  });
}
