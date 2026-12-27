const SVG_NS = "http://www.w3.org/2000/svg";

export function icon(name, size = 16) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const use = document.createElementNS(SVG_NS, "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

export function spinner() {
  const span = document.createElement("span");
  span.className = "spinner";
  span.setAttribute("aria-hidden", "true");
  return span;
}

/** Theme-aware Gate Arrow mark built via DOM (32px variant used in empty state and dialogs). */
export function gateMark(size = 32) {
  const svg = document.createElementNS(SVG_NS, "svg");
  const set = (node, attrs) => {
    for (const [key, value] of Object.entries(attrs)) {
      node.setAttribute(key, String(value));
    }
  };
  set(svg, { class: "brand-mark empty-pool__mark", viewBox: "0 0 28 28", width: size, height: size, "aria-hidden": "true", focusable: "false" });
  const rect = document.createElementNS(SVG_NS, "rect");
  set(rect, { class: "brand-mark__bg", x: 0.5, y: 0.5, width: 27, height: 27, rx: 7 });
  const posts = document.createElementNS(SVG_NS, "path");
  set(posts, { class: "brand-mark__posts", d: "M7.5 8.5V19.5M20.5 8.5V19.5", fill: "none", "stroke-width": 2, "stroke-linecap": "round" });
  const arrow = document.createElementNS(SVG_NS, "path");
  set(arrow, { class: "brand-mark__arrow", d: "M10.5 14H17.5M15 11.5L17.5 14L15 16.5", fill: "none", "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round" });
  svg.append(rect, posts, arrow);
  return svg;
}
