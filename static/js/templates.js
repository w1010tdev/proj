// 模板运行时：只负责挂载与清理，模板实现位于 slides/ 下。
import { renderers } from "./slides/registry.js";

let activeBuild = null;

export { renderers };

export function renderTemplate(templateId, slots) {
  cleanupTemplate();
  const renderer = renderers[templateId] || renderers.welcome;
  activeBuild = renderer.build(slots || {});
  return activeBuild;
}

export function cleanupTemplate() {
  if (activeBuild && typeof activeBuild.destroy === "function") {
    activeBuild.destroy();
  }
  activeBuild = null;
}
