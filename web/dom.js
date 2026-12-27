import { icon, spinner } from "./icons.js";

const PROP_KEYS = new Set(["value", "disabled", "checked", "selected", "hidden", "readOnly", "spellcheck", "autocomplete", "maxLength", "rows", "tabIndex", "href"]);

function appendChildren(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false || child === true) {
      continue;
    }
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

/** Build a DOM element with attributes, event listeners (on*), dataset, style, and children. */
export function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === null || value === undefined || value === false) {
      continue;
    }
    if (key === "text") {
      node.textContent = String(value);
    } else if (key === "class") {
      node.className = String(value);
    } else if (key === "dataset") {
      for (const [dataKey, dataValue] of Object.entries(value)) {
        if (dataValue !== null && dataValue !== undefined) {
          node.dataset[dataKey] = String(dataValue);
        }
      }
    } else if (key === "style") {
      Object.assign(node.style, value);
    } else if (key.startsWith("on") && typeof value === "function") {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (PROP_KEYS.has(key)) {
      node[key] = value;
    } else {
      node.setAttribute(key, value === true ? "" : String(value));
    }
  }
  appendChildren(node, children);
  return node;
}

export function clear(node, ...children) {
  node.replaceChildren();
  appendChildren(node, children);
  return node;
}

export function sk(width, height, radius = 4) {
  return h("div", { class: "sk", "aria-hidden": "true", style: { width: typeof width === "number" ? `${width}px` : width, height: typeof height === "number" ? `${height}px` : height, borderRadius: `${radius}px` } });
}

export function makeButton({ variant = "secondary", label, iconName, onClick, ariaLabel, className = "", data = {} }) {
  const attrs = { type: "button", class: `btn btn--${variant} ${className}`.trim(), dataset: data };
  if (ariaLabel) {
    attrs["aria-label"] = ariaLabel;
  }
  if (onClick) {
    attrs.onClick = onClick;
  }
  const button = h("button", attrs);
  if (iconName) {
    button.append(icon(iconName));
  }
  if (label !== undefined) {
    button.append(h("span", { class: "btn__label", text: label }));
  }
  return button;
}

export function iconButton({ name, label, onClick, danger = false, data = {}, disabled = false }) {
  return h(
    "button",
    { type: "button", class: `btn btn--icon${danger ? " btn--icon-danger" : ""}`, "aria-label": label, title: label, "data-tip": label, dataset: data, onClick, disabled },
    icon(name),
  );
}

export function setBusy(button, busy, busyLabel, iconName, idleLabel) {
  if (busy) {
    button.classList.add("is-busy");
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    clear(button, spinner(), h("span", { class: "btn__label", text: busyLabel }));
    return;
  }
  button.classList.remove("is-busy");
  button.removeAttribute("aria-busy");
  button.disabled = false;
  if (iconName) {
    clear(button, icon(iconName), h("span", { class: "btn__label", text: idleLabel }));
  } else {
    clear(button, h("span", { class: "btn__label", text: idleLabel }));
  }
}

export function buildBanner({ kind = "error", text, lead = null, actionLabel = null, onAction = null, blockAction = false, iconName = null }) {
  const body = h("div", { class: "banner__body" });
  if (lead) {
    body.append(h("span", { class: "callout__lead", text: lead }));
  }
  body.append(h("span", lead ? { class: "callout__rest", text } : { text }));
  if (actionLabel && onAction) {
    body.append(h("button", { type: "button", class: `banner__action${blockAction ? " banner__action--block" : ""}`, text: actionLabel, onClick: onAction }));
  }
  const iconNode = icon(iconName ?? (kind === "info" ? "info" : "alert"));
  iconNode.classList.add("banner__icon");
  return h("div", { class: `banner banner--${kind}`, role: kind === "error" ? "alert" : "status" }, iconNode, body);
}

export function emptyBlock({ title, body, actionLabel, onAction, iconName, panelState = false }) {
  const wrap = h("div", { class: "empty-block" });
  if (iconName) {
    const iconNode = icon(iconName);
    iconNode.classList.add("empty-block__icon");
    wrap.append(iconNode);
  }
  wrap.append(h("p", { class: "empty-block__title", text: title }), h("p", { class: "empty-block__body", text: body }));
  if (actionLabel && onAction) {
    const action = makeButton({ variant: "secondary", label: actionLabel, onClick: onAction, className: "empty-block__action" });
    wrap.append(action);
  }
  return wrap;
}

export function pill(pillKind, label) {
  return h("span", { class: `pill pill--${pillKind}` }, h("span", { class: "pill__dot", "aria-hidden": "true" }), h("span", { text: label }));
}
