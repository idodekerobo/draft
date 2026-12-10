"use client";

import type { MouseEvent, ReactNode } from "react";
import { CHECK_ICON_SVG, COPY_ICON_SVG } from "../context/markdown";

const COPIED_MS = 1_500;
const timers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

/** Click handler for rendered markdown: copies a code block's text when its copy button is pressed. */
export function copyCodeOnClick(event: MouseEvent<HTMLElement>) {
  const button = (event.target as HTMLElement).closest<HTMLElement>("[data-copy-code]");
  const code = button?.parentElement?.querySelector("pre");
  if (!button || !code) return;
  // If the clipboard is blocked, the button stays as it was.
  void navigator.clipboard.writeText(code.textContent ?? "").then(() => {
    button.innerHTML = CHECK_ICON_SVG;
    button.setAttribute("aria-label", "Copied");
    button.title = "Copied";
    clearTimeout(timers.get(button));
    timers.set(button, setTimeout(() => {
      button.innerHTML = COPY_ICON_SVG;
      button.setAttribute("aria-label", "Copy code");
      button.title = "Copy code";
    }, COPIED_MS));
  }).catch(() => {});
}

/** A container for rendered markdown html. Code blocks inside it get a working copy button. */
export function Prose({ html, className = "ui-prose" }: { html: string; className?: string }) {
  return <div className={className} onClick={copyCodeOnClick} dangerouslySetInnerHTML={{ __html: html }} />;
}

export function ProseShell({ children }: { children: ReactNode }) {
  return <div className="ui-prose" onClick={copyCodeOnClick}>{children}</div>;
}
