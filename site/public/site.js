const demo = document.querySelector(".demo");
const pickers = [...demo.querySelectorAll("[data-pick]")];
const frames = [...demo.querySelectorAll("[data-frame]")];
const pickerList = demo.querySelector(".pickers");
const mobile = matchMedia("(max-width: 680px)");
let activeIndex = 0;

function selectFrame(index, animate = false) {
  activeIndex = index;
  pickers.forEach((picker, i) => {
    const selected = i === index;
    picker.setAttribute("aria-selected", String(selected));
    picker.tabIndex = selected ? 0 : -1;
    frames[i].hidden = !selected;
    frames[i].classList.toggle("frame-change", selected && animate);
  });
}

function saveFrame() {
  // Local file previews also work on browsers that restrict the History API.
  if (!/^https?:$/.test(location.protocol)) return;
  const url = new URL(location.href);
  if (activeIndex === 0) url.searchParams.delete("view");
  else url.searchParams.set("view", frames[activeIndex].dataset.frame);
  if (url.hash.startsWith("#frame-")) url.hash = frames[activeIndex].id;
  history.replaceState(history.state, "", url);
}

function restoreFrame() {
  const hash = location.hash.slice(1);
  let index = frames.findIndex((frame) => frame.id === hash);
  if (index < 0) {
    const name = new URL(location.href).searchParams.get("view");
    index = frames.findIndex((frame) => frame.dataset.frame === name);
  }
  selectFrame(Math.max(index, 0));
}

function updateOrientation() {
  pickerList.setAttribute("aria-orientation", mobile.matches ? "horizontal" : "vertical");
}

pickerList.setAttribute("role", "tablist");
updateOrientation();
mobile.addEventListener("change", updateOrientation);
pickers.forEach((picker, index) => {
  const frame = frames[index];
  picker.setAttribute("role", "tab");
  picker.setAttribute("aria-controls", frame.id);
  frame.setAttribute("role", "tabpanel");
  frame.setAttribute("aria-labelledby", picker.id);
  frame.tabIndex = 0;
  picker.addEventListener("click", (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    selectFrame(index, true);
    saveFrame();
  });
});
pickerList.addEventListener("keydown", (event) => {
  const next = mobile.matches ? "ArrowRight" : "ArrowDown";
  const previous = mobile.matches ? "ArrowLeft" : "ArrowUp";
  const count = pickers.length;
  const keys = {
    [next]: (activeIndex + 1) % count,
    [previous]: (activeIndex + count - 1) % count,
    Home: 0,
    End: count - 1,
  };
  if (!Object.hasOwn(keys, event.key)) return;
  event.preventDefault();
  selectFrame(keys[event.key], true);
  pickers[activeIndex].focus({ preventScroll: true });
  saveFrame();
});
restoreFrame();
demo.classList.add("enhanced");
window.addEventListener("hashchange", () => {
  if (location.hash.startsWith("#frame-")) restoreFrame();
});
window.addEventListener("popstate", restoreFrame);
document.querySelector("[data-follow]").addEventListener("click", (event) => {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const target = frames.find((frame) => frame.id === event.currentTarget.hash.slice(1));
  selectFrame(frames.indexOf(target), true);
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: "start" });
});

const positions = [...document.querySelectorAll("[data-position]")];
document.querySelector("[data-language-link]").addEventListener("click", (event) => {
  const url = new URL(event.currentTarget.href);
  if (activeIndex === 0) url.searchParams.delete("view");
  else url.searchParams.set("view", frames[activeIndex].dataset.frame);
  const readingLine = document.querySelector(".mast").getBoundingClientRect().bottom + 18;
  const position = positions
    .filter((section) => section.getBoundingClientRect().top <= readingLine)
    .at(-1);
  // At the top, keep the other language at the top, including its masthead.
  url.hash = position && scrollY > 70 ? position.id : "";
  event.currentTarget.href = url.href;
});

const lightbox = document.querySelector("dialog");
if (typeof lightbox.showModal === "function") {
  const lightImage = document.querySelector("#light-image");
  const close = lightbox.querySelector("button");
  let opener;
  for (const frame of frames) {
    const zoom = frame.querySelector("[data-zoom]");
    zoom.setAttribute("aria-haspopup", "dialog");
    zoom.addEventListener("click", (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      opener = zoom;
      const capture = frame.querySelector(".capture");
      lightImage.src = capture.currentSrc || capture.src;
      lightImage.alt = capture.alt;
      document.querySelector("#light-title").textContent =
        pickers[activeIndex].querySelector("strong").textContent;
      document.querySelector("#light-caption").textContent = frame.querySelector(
        "figcaption span:last-child",
      ).textContent;
      document.querySelector("#light-original").href = zoom.href;
      lightbox.showModal();
      close.focus();
    });
  }
  close.addEventListener("click", () => lightbox.close());
  lightbox.addEventListener("click", (event) => {
    if (event.target !== lightbox) return;
    const box = lightbox.getBoundingClientRect();
    if (
      event.clientX < box.left ||
      event.clientX > box.right ||
      event.clientY < box.top ||
      event.clientY > box.bottom
    )
      lightbox.close();
  });
  lightbox.addEventListener("close", () => opener?.focus({ preventScroll: true }));
}
