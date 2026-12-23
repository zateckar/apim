import { useSyncExternalStore } from "react";
import CodeMirror, { type ReactCodeMirrorProps } from "@uiw/react-codemirror";

const root = () => document.documentElement;

function watch(changed: () => void) {
  const observer = new MutationObserver(changed);
  observer.observe(root(), { attributes: true, attributeFilter: ["data-theme"] });
  return () => observer.disconnect();
}

/**
 * The code editor, in the theme the portal is in.
 *
 * The library draws light unless it is told otherwise, and none of its five uses told it: a white
 * block with near-white text in the dark theme (review 2026-12-23 §H7). So this is the one place
 * that imports it, and it follows the attribute the shell sets rather than being handed the theme
 * by every form that holds an editor.
 */
export function CodeEditor(props: Omit<ReactCodeMirrorProps, "theme">) {
  const theme = useSyncExternalStore(watch, () => (root().dataset.theme === "dark" ? "dark" : "light"));
  return <CodeMirror {...props} theme={theme} />;
}
